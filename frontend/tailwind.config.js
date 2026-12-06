import animate from 'tailwindcss-animate';

/** @type {import('tailwindcss').Config} */
export default {
    darkMode: ['class'],
    content: ['index.html', 'src/**/*.{js,ts,jsx,tsx,html,css}'],
    theme: {
        container: {
            center: true,
            padding: '2rem',
            screens: {
                '2xl': '1400px'
            }
        },
        extend: {
            colors: {
                border: 'oklch(var(--border))',
                input: 'oklch(var(--input))',
                ring: 'oklch(var(--ring) / <alpha-value>)',
                background: 'oklch(var(--background))',
                foreground: 'oklch(var(--foreground))',
                primary: {
                    DEFAULT: 'oklch(var(--primary) / <alpha-value>)',
                    foreground: 'oklch(var(--primary-foreground))'
                },
                secondary: {
                    DEFAULT: 'oklch(var(--secondary) / <alpha-value>)',
                    foreground: 'oklch(var(--secondary-foreground))'
                },
                destructive: {
                    DEFAULT: 'oklch(var(--destructive) / <alpha-value>)',
                    foreground: 'oklch(var(--destructive-foreground))'
                },
                muted: {
                    DEFAULT: 'oklch(var(--muted) / <alpha-value>)',
                    foreground: 'oklch(var(--muted-foreground) / <alpha-value>)'
                },
                accent: {
                    DEFAULT: 'oklch(var(--accent) / <alpha-value>)',
                    foreground: 'oklch(var(--accent-foreground))'
                },
                popover: {
                    DEFAULT: 'oklch(var(--popover))',
                    foreground: 'oklch(var(--popover-foreground))'
                },
                card: {
                    DEFAULT: 'oklch(var(--card))',
                    foreground: 'oklch(var(--card-foreground))'
                },
                // Horror-themed game colors
                'horror-red': 'oklch(var(--horror-red))',
                'horror-dark': 'oklch(var(--horror-dark))',
                'horror-light': 'oklch(var(--horror-light))',
                'coin-gold': 'oklch(var(--coin-gold))',
                'monster-purple': 'oklch(var(--monster-purple))'
            },
            borderRadius: {
                lg: 'var(--radius)',
                md: 'calc(var(--radius) - 2px)',
                sm: 'calc(var(--radius) - 4px)'
            },
            boxShadow: {
                xs: '0 1px 2px 0 rgba(0,0,0,0.05)',
                'horror': '0 0 30px oklch(var(--horror-red) / 0.4), 0 0 60px oklch(var(--horror-red) / 0.2)'
            },
            keyframes: {
                'pulse-horror': {
                    '0%, 100%': {
                        boxShadow: '0 0 10px oklch(var(--horror-red) / 0.5)',
                        borderColor: 'oklch(var(--horror-red) / 0.5)'
                    },
                    '50%': {
                        boxShadow: '0 0 30px oklch(var(--horror-red) / 0.8)',
                        borderColor: 'oklch(var(--horror-red) / 0.8)'
                    }
                }
            },
            animation: {
                'pulse-horror': 'pulse-horror 2s ease-in-out infinite'
            }
        }
    },
    plugins: [animate]
};
