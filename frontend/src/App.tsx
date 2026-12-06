import { MazeGame } from './components/MazeGame';
import { useMemphis } from './useMemphis';

function App() {
  const auth = useMemphis();
  return (
    <div className="h-screen w-screen flex flex-col horror-bg overflow-hidden">
      <main className="flex-1 flex items-center justify-center overflow-hidden px-2 py-2">
        <div className="flex-1 flex items-center justify-center">
          <MazeGame auth={auth} />
        </div>
      </main>

      <footer className="border-t border-horror-red/25 bg-black/40 backdrop-blur-sm flex-shrink-0">
        <div className="container mx-auto px-4 py-1 text-center text-[11px] text-muted-foreground/70 tracking-wide">
          © 2026 · served from the chain · live on the{' '}
          <span className="text-horror-red font-semibold">Thebes</span> substrate
        </div>
      </footer>
    </div>
  );
}

export default App;
