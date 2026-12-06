// Revenge of The Retrieved 2D — backend canister on the Thebes substrate.
//
// The game runs in the browser; this canister is the authority for
// everything worth cheating at:
//
//  * Tally (runs / escapes / captures) — counted only for signed-in
//    Memphis players, shown on the menu screen.
//  * Usernames — a public display name per Memphis identity, unique,
//    shown on the scoreboard (basra pattern).
//  * Scoreboard — best gems-in-one-playthrough per player.
//  * Active runs — the anti-tamper core. The client never sends a
//    score. It opens a run, reports gems ONE AT A TIME as it collects
//    them, and the canister keeps the count with plausibility floors
//    (a minimum gap between gems, a minimum level duration, five gems
//    per level). Dying finalizes the run at the SERVER's count.
//    Someone poking at the console can drop their own gem calls or end
//    their run early; they cannot add gems faster than the floors
//    allow, cannot exceed 5 per level without completing it, and
//    cannot submit an invented total.
//
// Replies are JSON-in-text because the frontend's hand-rolled Candid
// client decodes primitives only.
//
// Built with `moc --legacy-persistence` (see thebes.toml): the stable
// fields below survive `deploy --upgrade`. Active runs are transient on
// purpose — an upgrade ends in-flight games, nothing more.

import Map "mo:core/Map";
import Text "mo:core/Text";
import Nat "mo:core/Nat";
import Int "mo:core/Int";
import Char "mo:core/Char";
import Iter "mo:core/Iter";
import Array "mo:core/Array";
import List "mo:core/List";
import Order "mo:core/Order";
import Runtime "mo:core/Runtime";
import Time "mo:core/Time";

persistent actor Backend {

  // ─── Global tally ──────────────────────────────────────────────────

  var runs : Nat = 0;
  var escapes : Nat = 0;
  var captures : Nat = 0;

  // The pre-auth numbers included anonymous visitors and deploy tests.
  // Zero them exactly once, the first time this code runs (checked lazily
  // rather than in a postupgrade hook: a trapping hook silently rolls an
  // upgrade back).
  var authEraStarted : Bool = false;

  func ensureAuthEra() {
    if (not authEraStarted) {
      runs := 0;
      escapes := 0;
      captures := 0;
      authEraStarted := true;
    };
  };

  public query func get_stats() : async Text {
    // Queries cannot persist the lazy reset; report the zeroed view until
    // the first update call makes it stick.
    if (not authEraStarted) {
      return "{\"runs\":0,\"escapes\":0,\"captures\":0}";
    };
    "{\"runs\":" # Nat.toText(runs)
    # ",\"escapes\":" # Nat.toText(escapes)
    # ",\"captures\":" # Nat.toText(captures) # "}"
  };

  // ─── Shared helpers ────────────────────────────────────────────────

  transient let maxNameLength : Nat = 40;

  func escapeJson(t : Text) : Text {
    var out = "";
    for (c in t.chars()) {
      if (c == '\"') { out #= "\\\"" } else if (c == '\\') { out #= "\\\\" } else if (Char.toNat32(c) < 32) {
        out #= " ";
      } else { out #= Text.fromChar(c) };
    };
    out;
  };

  func lowerAscii(t : Text) : Text {
    Text.map(
      t,
      func(c : Char) : Char {
        let n = Char.toNat32(c);
        if (n >= 65 and n <= 90) { Char.fromNat32(n + 32) } else { c };
      },
    );
  };

  // A player key is a Memphis identity name, e.g. "kareem.thebes".
  func requirePlayer(name : Text) {
    let size = Text.size(name);
    if (size < 3 or size > maxNameLength) { Runtime.trap("bad identity name") };
    if (not Text.endsWith(name, #text ".thebes")) {
      Runtime.trap("player must be a Memphis identity (name.thebes)");
    };
  };

  // ─── Player profiles (usernames, basra pattern) ────────────────────
  //
  // A signed-in player may pick a public username shown on the
  // scoreboard. Stored by Memphis name so scores stay keyed by the
  // stable identity and a rename updates every display at once.

  let profiles = Map.empty<Text, Text>(); // memphis name -> username
  let usernameIndex = Map.empty<Text, Text>(); // lower(username) -> memphis name

  transient let minUsername : Nat = 3;
  transient let maxUsername : Nat = 24;

  func validateUsername(u : Text) {
    let size = Text.size(u);
    if (size < minUsername or size > maxUsername) {
      Runtime.trap("username must be 3-24 characters");
    };
    for (c in u.chars()) {
      let n = Char.toNat32(c);
      if (n < 32) { Runtime.trap("username has invalid characters") };
      if (c == '\"' or c == '\\') { Runtime.trap("username has invalid characters") };
    };
    if (Text.endsWith(u, #text ".thebes")) {
      Runtime.trap("usernames may not end in .thebes");
    };
  };

  public func set_username(memphisName : Text, username : Text) : async Text {
    requirePlayer(memphisName);
    let trimmed = Text.trim(username, #char ' ');
    validateUsername(trimmed);
    let key = lowerAscii(trimmed);
    switch (Map.get(usernameIndex, Text.compare, key)) {
      case (?owner) {
        if (owner != memphisName) { Runtime.trap("that username is already taken") };
      };
      case null {};
    };
    switch (Map.get(profiles, Text.compare, memphisName)) {
      case (?old) { ignore Map.delete(usernameIndex, Text.compare, lowerAscii(old)) };
      case null {};
    };
    Map.add(profiles, Text.compare, memphisName, trimmed);
    Map.add(usernameIndex, Text.compare, key, memphisName);
    trimmed;
  };

  public query func get_username(memphisName : Text) : async Text {
    switch (Map.get(profiles, Text.compare, memphisName)) {
      case (?u) { u };
      case null { "" };
    };
  };

  func displayNameFor(key : Text) : Text {
    switch (Map.get(profiles, Text.compare, key)) {
      case (?u) { u };
      case null { key };
    };
  };

  // ─── Scoreboard: best gems-in-one-playthrough per player ───────────

  let scores = Map.empty<Text, Nat>(); // memphis name -> best run

  transient let maxEntries : Nat = 1_000;
  transient let topCount : Nat = 10;

  public query func get_high_scores() : async Text {
    topJson();
  };

  func recordBest(player : Text, score : Nat) {
    switch (Map.get(scores, Text.compare, player)) {
      case (?existing) {
        if (score > existing) { Map.add(scores, Text.compare, player, score) };
      };
      case null {
        if (Map.size(scores) >= maxEntries) { evictLowestBelow(score) };
        Map.add(scores, Text.compare, player, score);
      };
    };
  };

  func evictLowestBelow(incoming : Nat) {
    var minKey : ?Text = null;
    var minVal : Nat = 0;
    for ((k, v) in Map.entries(scores)) {
      switch (minKey) {
        case null { minKey := ?k; minVal := v };
        case (?_) { if (v < minVal) { minKey := ?k; minVal := v } };
      };
    };
    switch (minKey) {
      case (?k) {
        if (incoming <= minVal) {
          Runtime.trap("scoreboard is full and this score does not beat the lowest entry");
        };
        ignore Map.delete(scores, Text.compare, k);
      };
      case null {};
    };
  };

  func topJson() : Text {
    let all = Iter.toArray(Map.entries(scores));
    let sorted = Array.sort<(Text, Nat)>(
      all,
      func(a : (Text, Nat), b : (Text, Nat)) : Order.Order {
        switch (Nat.compare(b.1, a.1)) {
          case (#equal) { Text.compare(a.0, b.0) };
          case (other) { other };
        };
      },
    );
    var out = "[";
    var i = 0;
    label build for ((name, score) in sorted.values()) {
      if (i >= topCount) { break build };
      if (i > 0) { out #= "," };
      out #= "{\"name\":\"" # escapeJson(displayNameFor(name)) # "\",\"score\":" # Nat.toText(score) # "}";
      i += 1;
    };
    out # "]";
  };

  // ─── Active runs (server-side score authority) ─────────────────────
  //
  // Transient by design: a run is minutes long and worthless after an
  // upgrade. The floors below are the anti-tamper argument — gems are
  // maximally spaced in a 25x13 maze, so honest play can't violate
  // them, while scripted calls gain nothing over just playing.

  type Run = {
    player : Text;
    gems : Nat; // the score: total gems this playthrough, counted HERE
    levelGems : Nat; // gems reported in the current maze (max 5)
    level : Nat;
    startedAt : Int;
    levelStartedAt : Int;
    lastGemAt : Int;
  };

  transient let activeRuns = Map.empty<Text, Run>();
  transient var runNonce : Nat = 0;

  transient let maxActiveRuns : Nat = 300;
  transient let gemsPerLevel : Nat = 5;
  transient let runIdleNs : Int = 10 * 60 * 1_000_000_000; // 10 min
  transient let minGemGapNs : Int = 1_500_000_000; // gems are far apart
  transient let minLevelNs : Int = 12 * 1_000_000_000; // 5 spread-out gems
  transient let maxRunScore : Nat = 100_000;

  transient let idAlphabet : [Char] = Text.toArray("abcdefghjkmnpqrstuvwxyz23456789");

  func genRunId() : Text {
    var s = Int.abs(Time.now()) + runNonce * 7919;
    runNonce += 1;
    var id = "";
    var i = 0;
    while (i < 12) {
      s := (s * 6364136223846793005 + 1442695040888963407) % 9_223_372_036_854_775_808;
      id #= Text.fromChar(idAlphabet[s % idAlphabet.size()]);
      i += 1;
    };
    id;
  };

  func getRun(id : Text) : Run {
    switch (Map.get(activeRuns, Text.compare, id)) {
      case (?r) { r };
      case null { Runtime.trap("run not found (it may have expired)") };
    };
  };

  func gcRuns() {
    let now = Time.now();
    let stale = List.empty<Text>();
    for ((id, r) in Map.entries(activeRuns)) {
      if (now - r.lastGemAt > runIdleNs) { List.add(stale, id) };
    };
    for (id in List.values(stale)) {
      ignore Map.delete(activeRuns, Text.compare, id);
    };
  };

  /// A signed-in player enters the maze. Counts toward the tally and
  /// returns the run id every later call refers to.
  public func start_run(name : Text) : async Text {
    ensureAuthEra();
    requirePlayer(name);
    gcRuns();
    if (Map.size(activeRuns) >= maxActiveRuns) {
      Runtime.trap("too many active runs — try again in a minute");
    };
    runs += 1;
    let id = genRunId();
    let now = Time.now();
    Map.add(
      activeRuns,
      Text.compare,
      id,
      {
        player = name;
        gems = 0;
        levelGems = 0;
        level = 1;
        startedAt = now;
        levelStartedAt = now;
        lastGemAt = now;
      },
    );
    id;
  };

  /// One collected gem. Returns the server-side total for this run.
  public func record_gem(id : Text) : async Nat {
    let r = getRun(id);
    let now = Time.now();
    if (r.levelGems >= gemsPerLevel) {
      Runtime.trap("this maze has no gems left");
    };
    if (now - r.lastGemAt < minGemGapNs) {
      Runtime.trap("gems cannot be collected that fast");
    };
    if (r.gems >= maxRunScore) { Runtime.trap("score limit reached") };
    let nr = { r with gems = r.gems + 1; levelGems = r.levelGems + 1; lastGemAt = now };
    Map.add(activeRuns, Text.compare, id, nr);
    nr.gems;
  };

  /// All gems taken, on to the next maze. Counts as an escape.
  /// Requires at least 4 recorded gems (one dropped call is forgiven —
  /// a slow consensus round must not end an honest run) and a plausible
  /// level duration.
  public func complete_level(id : Text) : async Nat {
    let r = getRun(id);
    let now = Time.now();
    if (r.levelGems + 1 < gemsPerLevel) { Runtime.trap("level is not complete") };
    if (now - r.levelStartedAt < minLevelNs) {
      Runtime.trap("levels cannot be cleared that fast");
    };
    escapes += 1;
    let nr = { r with level = r.level + 1; levelGems = 0; levelStartedAt = now; lastGemAt = now };
    Map.add(activeRuns, Text.compare, id, nr);
    nr.level;
  };

  /// The monster won. Finalizes the run at the server's gem count,
  /// updates the player's best, and answers {"score":N,"best":M}.
  public func die_run(id : Text) : async Text {
    let r = getRun(id);
    ignore Map.delete(activeRuns, Text.compare, id);
    captures += 1;
    let prev = switch (Map.get(scores, Text.compare, r.player)) {
      case (?p) { p };
      case null { 0 };
    };
    if (r.gems > prev) { recordBest(r.player, r.gems) };
    let best = if (r.gems > prev) { r.gems } else { prev };
    "{\"score\":" # Nat.toText(r.gems) # ",\"best\":" # Nat.toText(best) # "}";
  };

  /// The player walked away (Home / pause-quit). Nothing is recorded.
  public func abandon_run(id : Text) : async Text {
    ignore Map.delete(activeRuns, Text.compare, id);
    "ok";
  };

  // ─── Multiplayer rooms (basra pattern, adapted for real time) ──────
  //
  // Two humans share one maze: one is the prisoner, one the monster.
  // The canister is a rendezvous + mailbox, not a referee: each player
  // posts their own state channel (position + game events) with
  // overwrite semantics and polls the other's. Both channels carry a
  // seq the pollers watch. Roles and the maze seed are resolved HERE at
  // start_game so both clients learn them atomically from room_status.
  // Multiplayer runs are honor games — nothing touches the tally or
  // the scoreboard.

  type Room = {
    hostSender : Text;
    hostName : Text;
    hostReady : Bool;
    isPublic : Bool; // listed in list_public_rooms while waiting for a guest
    guestSender : ?Text;
    guestName : Text;
    guestReady : Bool;
    phase : Text; // "lobby" | "playing" | "dead"
    hostPick : Text; // "monster" | "prisoner" | "random" (lobby role wish)
    guestPick : Text;
    hostRole : Text; // "" until start, then "monster" | "prisoner"
    mazeSeed : Nat; // 0 until start; both clients generate the maze from it
    hostState : Text; // host-posted net state JSON ("" = none yet)
    hostSeq : Nat;
    guestState : Text; // guest-posted net state JSON ("" = none yet)
    guestSeq : Nat;
    hostSig : Text; // WebRTC signaling blob (SDP with inline candidates).
    guestSig : Text; // Fallback channel when the gateway RT lane is absent.
    lastTouch : Int; // Time.now() ns, for GC
    hostSeen : Int; // presence heartbeats (ping) — a vanished tab
    guestSeen : Int; // stops pinging and the other side notices
  };

  // Rooms are 2-hour throwaways: transient on purpose, so the Room
  // shape can evolve without stable migrations. An upgrade ends any
  // in-flight game; clients see "gone" and offer the way home.
  transient let rooms = Map.empty<Text, Room>();

  transient let maxRooms : Nat = 200;
  transient let maxNetBytes : Nat = 2_000;
  transient let maxSigBytes : Nat = 16_000; // an SDP with inline candidates
  transient let roomIdleNs : Int = 2 * 60 * 60 * 1_000_000_000; // 2h
  transient let deadIdleNs : Int = 5 * 60 * 1_000_000_000; // 5min
  transient var roomNonce : Nat = 0;

  // No 0/O/1/I/L — room codes get read aloud.
  transient let roomAlphabet : [Char] = Text.toArray("ABCDEFGHJKMNPQRSTUVWXYZ23456789");

  func roomRand() : Nat {
    var s = Int.abs(Time.now()) + roomNonce * 7919;
    roomNonce += 1;
    s := (s * 6364136223846793005 + 1442695040888963407) % 9_223_372_036_854_775_808;
    s;
  };

  func genRoomId() : Text {
    // Pseudo-random is fine here: codes only need to be unguessable-ish
    // and collision-free, and we retry on collision.
    var s = roomRand();
    var id = "";
    var i = 0;
    while (i < 6) {
      s := (s * 6364136223846793005 + 1442695040888963407) % 9_223_372_036_854_775_808;
      id #= Text.fromChar(roomAlphabet[s % roomAlphabet.size()]);
      i += 1;
    };
    id;
  };

  func gcRooms() {
    let now = Time.now();
    let stale = List.empty<Text>();
    for ((id, r) in Map.entries(rooms)) {
      let idle = now - r.lastTouch;
      if (idle > roomIdleNs or (r.phase == "dead" and idle > deadIdleNs)) {
        List.add(stale, id);
      };
    };
    for (id in List.values(stale)) {
      ignore Map.delete(rooms, Text.compare, id);
    };
  };

  func getRoom(id : Text) : Room {
    switch (Map.get(rooms, Text.compare, id)) {
      case (?r) { r };
      case null { Runtime.trap("room not found (it may have expired)") };
    };
  };

  func requireSender(sender : Text) {
    if (Text.size(sender) == 0 or Text.size(sender) > 64) {
      Runtime.trap("bad sender");
    };
  };

  func requirePick(pick : Text) {
    if (pick != "monster" and pick != "prisoner" and pick != "random") {
      Runtime.trap("role must be \"monster\", \"prisoner\" or \"random\"");
    };
  };

  public func create_room(sender : Text, name : Text, visibility : Text) : async Text {
    requireSender(sender);
    if (Text.size(name) == 0 or Text.size(name) > maxNameLength) {
      Runtime.trap("bad player name");
    };
    let isPublic = switch (visibility) {
      case ("public") { true };
      case ("private") { false };
      case (_) { Runtime.trap("visibility must be \"public\" or \"private\"") };
    };
    gcRooms();
    if (Map.size(rooms) >= maxRooms) {
      Runtime.trap("all rooms are busy — try again in a few minutes");
    };
    var id = genRoomId();
    while (Map.get(rooms, Text.compare, id) != null) { id := genRoomId() };
    Map.add(
      rooms,
      Text.compare,
      id,
      {
        hostSender = sender;
        hostName = name;
        hostReady = false;
        isPublic = isPublic;
        guestSender = null;
        guestName = "";
        guestReady = false;
        phase = "lobby";
        hostPick = "random";
        guestPick = "random";
        hostRole = "";
        mazeSeed = 0;
        hostState = "";
        hostSeq = 0;
        guestState = "";
        guestSeq = 0;
        hostSig = "";
        guestSig = "";
        lastTouch = Time.now();
        hostSeen = Time.now();
        guestSeen = Time.now();
      },
    );
    id;
  };

  /// Open public rooms, freshest activity first, as JSON
  /// [{"roomId":…,"hostName":…}]. A room is listed while it is a public
  /// lobby with no guest and a host whose heartbeat is still fresh —
  /// abandoned tabs drop off the list within half a minute, well before GC.
  transient let listHostFreshNs : Int = 25 * 1_000_000_000; // ~2 missed pings
  transient let listMax : Nat = 50;

  public query func list_public_rooms() : async Text {
    let now = Time.now();
    let open = List.empty<(Text, Room)>();
    for ((id, r) in Map.entries(rooms)) {
      if (r.isPublic and r.phase == "lobby" and r.guestSender == null and now - r.hostSeen <= listHostFreshNs) {
        List.add(open, (id, r));
      };
    };
    let sorted = Array.sort<(Text, Room)>(
      Iter.toArray(List.values(open)),
      func(a : (Text, Room), b : (Text, Room)) : Order.Order {
        Int.compare(b.1.lastTouch, a.1.lastTouch);
      },
    );
    var out = "[";
    var i = 0;
    label build for ((id, r) in sorted.values()) {
      if (i >= listMax) { break build };
      if (i > 0) { out #= "," };
      out #= "{\"roomId\":\"" # escapeJson(id) # "\",\"hostName\":\"" # escapeJson(r.hostName) # "\"}";
      i += 1;
    };
    out # "]";
  };

  public func join_room(id : Text, sender : Text, name : Text) : async Text {
    requireSender(sender);
    if (Text.size(name) == 0 or Text.size(name) > maxNameLength) {
      Runtime.trap("bad player name");
    };
    let r = getRoom(id);
    if (r.phase != "lobby") { Runtime.trap("this game has already started") };
    if (r.hostSender == sender) { Runtime.trap("you are the host of this room") };
    switch (r.guestSender) {
      case (?g) {
        if (g != sender) { Runtime.trap("room is full") };
      };
      case null {};
    };
    Map.add(
      rooms,
      Text.compare,
      id,
      { r with guestSender = ?sender; guestName = name; lastTouch = Time.now(); guestSeen = Time.now() },
    );
    "ok";
  };

  /// Presence heartbeat — each player calls this every few seconds
  /// while in a room. room_status exposes each side's last-seen stamp,
  /// so a closed tab is noticed without any explicit leave.
  public func ping(id : Text, sender : Text) : async Text {
    requireSender(sender);
    switch (Map.get(rooms, Text.compare, id)) {
      case null { "gone" };
      case (?r) {
        let now = Time.now();
        if (r.hostSender == sender) {
          Map.add(rooms, Text.compare, id, { r with hostSeen = now; lastTouch = now });
        } else if (r.guestSender == ?sender) {
          Map.add(rooms, Text.compare, id, { r with guestSeen = now; lastTouch = now });
        };
        "ok";
      };
    };
  };

  /// Wish for a role while in the lobby. Conflicting or random wishes
  /// are settled by the maze at start_game.
  public func set_role(id : Text, sender : Text, pick : Text) : async Text {
    requireSender(sender);
    requirePick(pick);
    let r = getRoom(id);
    if (r.phase != "lobby") { Runtime.trap("game already started") };
    if (r.hostSender == sender) {
      Map.add(rooms, Text.compare, id, { r with hostPick = pick; lastTouch = Time.now() });
    } else if (r.guestSender == ?sender) {
      Map.add(rooms, Text.compare, id, { r with guestPick = pick; lastTouch = Time.now() });
    } else {
      Runtime.trap("you are not in this room");
    };
    "ok";
  };

  public func set_ready(id : Text, sender : Text, ready : Text) : async Text {
    requireSender(sender);
    let r = getRoom(id);
    if (r.phase != "lobby") { Runtime.trap("game already started") };
    let flag = ready == "1";
    if (r.hostSender == sender) {
      Map.add(rooms, Text.compare, id, { r with hostReady = flag; lastTouch = Time.now() });
    } else if (r.guestSender == ?sender) {
      Map.add(rooms, Text.compare, id, { r with guestReady = flag; lastTouch = Time.now() });
    } else {
      Runtime.trap("you are not in this room");
    };
    "ok";
  };

  /// Host starts the match. Resolves the roles — two different explicit
  /// wishes are honored; anything else (both the same, or any "random")
  /// is a coin flip — and rolls the maze seed both clients build from.
  public func start_game(id : Text, sender : Text) : async Text {
    requireSender(sender);
    let r = getRoom(id);
    if (r.hostSender != sender) { Runtime.trap("only the host can start the game") };
    if (r.phase != "lobby") { Runtime.trap("game already started") };
    if (r.guestSender == null) { Runtime.trap("waiting for a second player") };
    if (not (r.hostReady and r.guestReady)) { Runtime.trap("both players must be ready") };
    let hostRole = if (r.hostPick == "monster" and r.guestPick == "prisoner") {
      "monster";
    } else if (r.hostPick == "prisoner" and r.guestPick == "monster") {
      "prisoner";
    } else if (roomRand() % 2 == 0) { "monster" } else { "prisoner" };
    var seed = roomRand() % 4_294_967_296; // clients mix it as a 32-bit value
    if (seed == 0) { seed := 1 }; // 0 means "not started" in room_status
    Map.add(
      rooms,
      Text.compare,
      id,
      {
        r with phase = "playing";
        hostRole = hostRole;
        mazeSeed = seed;
        hostState = "";
        hostSeq = 0;
        guestState = "";
        guestSeq = 0;
        hostSig = "";
        guestSig = "";
        lastTouch = Time.now();
      },
    );
    "ok";
  };

  /// WebRTC signaling fallback: when the gateway has no RT lane (or it
  /// cannot connect), each side posts its SDP blob here once and polls
  /// the other's out of room_status. Slow (one consensus round) but it
  /// only happens once per match, during the role-reveal hold.
  public func post_signal(id : Text, sender : Text, sig : Text) : async Text {
    requireSender(sender);
    if (Text.size(sig) == 0 or Text.size(sig) > maxSigBytes) {
      Runtime.trap("bad signal payload");
    };
    let r = getRoom(id);
    if (r.phase != "playing") { Runtime.trap("game is not running") };
    let now = Time.now();
    if (r.hostSender == sender) {
      Map.add(rooms, Text.compare, id, { r with hostSig = sig; hostSeen = now; lastTouch = now });
    } else if (r.guestSender == ?sender) {
      Map.add(rooms, Text.compare, id, { r with guestSig = sig; guestSeen = now; lastTouch = now });
    } else {
      Runtime.trap("you are not in this room");
    };
    "ok";
  };

  /// Either player publishes their side of the game — position plus the
  /// events they are authoritative for. Overwrite semantics: only the
  /// freshest state matters in a real-time chase, so nothing queues.
  public func post_net(id : Text, sender : Text, state : Text) : async Text {
    requireSender(sender);
    if (Text.size(state) == 0 or Text.size(state) > maxNetBytes) {
      Runtime.trap("bad state payload");
    };
    let r = getRoom(id);
    if (r.phase != "playing") { Runtime.trap("game is not running") };
    let now = Time.now();
    if (r.hostSender == sender) {
      Map.add(rooms, Text.compare, id, { r with hostState = state; hostSeq = r.hostSeq + 1; hostSeen = now; lastTouch = now });
    } else if (r.guestSender == ?sender) {
      Map.add(rooms, Text.compare, id, { r with guestState = state; guestSeq = r.guestSeq + 1; guestSeen = now; lastTouch = now });
    } else {
      Runtime.trap("you are not in this room");
    };
    "ok";
  };

  /// After a round ends, either player can pull the room back to the
  /// lobby for a rematch. Ready flags and roles reset; wishes survive.
  public func back_to_lobby(id : Text, sender : Text) : async Text {
    requireSender(sender);
    let r = getRoom(id);
    if (r.phase != "playing") { Runtime.trap("the room is not in a game") };
    if (r.hostSender != sender and r.guestSender != ?sender) {
      Runtime.trap("you are not in this room");
    };
    Map.add(
      rooms,
      Text.compare,
      id,
      {
        r with phase = "lobby";
        hostReady = false;
        guestReady = false;
        hostRole = "";
        mazeSeed = 0;
        hostState = "";
        hostSeq = 0;
        guestState = "";
        guestSeq = 0;
        hostSig = "";
        guestSig = "";
        lastTouch = Time.now();
      },
    );
    "ok";
  };

  /// Either player abandons the room; the other side's poll sees "dead".
  public func leave_room(id : Text, sender : Text) : async Text {
    requireSender(sender);
    switch (Map.get(rooms, Text.compare, id)) {
      case null { "ok" }; // already gone — leaving is idempotent
      case (?r) {
        if (r.hostSender == sender or r.guestSender == ?sender) {
          Map.add(rooms, Text.compare, id, { r with phase = "dead"; lastTouch = Time.now() });
        };
        "ok";
      };
    };
  };

  public query func room_status(id : Text, sender : Text) : async Text {
    switch (Map.get(rooms, Text.compare, id)) {
      case null { "{\"phase\":\"gone\"}" };
      case (?r) {
        let youAre = if (r.hostSender == sender) { "host" } else if (r.guestSender == ?sender) {
          "guest";
        } else { "spectator" };
        var out = "{\"phase\":\"" # escapeJson(r.phase) # "\"";
        out #= ",\"roomId\":\"" # escapeJson(id) # "\"";
        out #= ",\"hostName\":\"" # escapeJson(r.hostName) # "\"";
        out #= ",\"hostReady\":" # (if (r.hostReady) { "true" } else { "false" });
        out #= ",\"isPublic\":" # (if (r.isPublic) { "true" } else { "false" });
        out #= ",\"guestName\":" # (
          switch (r.guestSender) {
            case null { "null" };
            case (?_) { "\"" # escapeJson(r.guestName) # "\"" };
          }
        );
        out #= ",\"guestReady\":" # (if (r.guestReady) { "true" } else { "false" });
        out #= ",\"youAre\":\"" # youAre # "\"";
        out #= ",\"hostPick\":\"" # escapeJson(r.hostPick) # "\"";
        out #= ",\"guestPick\":\"" # escapeJson(r.guestPick) # "\"";
        out #= ",\"hostRole\":\"" # escapeJson(r.hostRole) # "\"";
        out #= ",\"mazeSeed\":" # Nat.toText(r.mazeSeed);
        out #= ",\"hostSeq\":" # Nat.toText(r.hostSeq);
        out #= ",\"guestSeq\":" # Nat.toText(r.guestSeq);
        // Raw heartbeat stamps (ms), NOT server-computed ages: this is a
        // query, and each validator's query-time clock can differ — the
        // stamps are consensus state and identical everywhere. The client
        // watches whether the opponent's stamp keeps advancing.
        out #= ",\"hostSeenMs\":" # Nat.toText(Int.abs(r.hostSeen) / 1_000_000);
        out #= ",\"guestSeenMs\":" # (
          switch (r.guestSender) {
            case null { "null" };
            case (?_) { Nat.toText(Int.abs(r.guestSeen) / 1_000_000) };
          }
        );
        // Net states travel as ESCAPED STRINGS, not embedded JSON: a
        // player-posted payload is untrusted text, and embedding it raw
        // would let one side inject keys into (or break) the status
        // object both clients parse. The client JSON.parses twice.
        out #= ",\"hostState\":" # (
          if (r.hostState == "") { "null" } else { "\"" # escapeJson(r.hostState) # "\"" }
        );
        out #= ",\"guestState\":" # (
          if (r.guestState == "") { "null" } else { "\"" # escapeJson(r.guestState) # "\"" }
        );
        // Signaling blobs: only interesting to the OTHER side, and only
        // until its answer/offer is applied — omit your own to keep the
        // poll payload small.
        out #= ",\"hostSig\":" # (
          if (r.hostSig == "" or youAre == "host") { "null" } else { "\"" # escapeJson(r.hostSig) # "\"" }
        );
        out #= ",\"guestSig\":" # (
          if (r.guestSig == "" or youAre == "guest") { "null" } else { "\"" # escapeJson(r.guestSig) # "\"" }
        );
        out # "}";
      };
    };
  };
};
