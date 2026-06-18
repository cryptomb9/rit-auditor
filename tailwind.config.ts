import type { Config } from "tailwindcss";

const config: Config = {
  content: ["./app/**/*.{js,ts,jsx,tsx,mdx}", "./components/**/*.{js,ts,jsx,tsx,mdx}", "./lib/**/*.{js,ts,jsx,tsx,mdx}"],
  theme: {
    extend: {
      colors: {
        ritual: {
          ink: "#070914",
          panel: "#11162a",
          line: "#293152",
          purple: "#8b5cf6",
          blue: "#38bdf8",
          cyan: "#22d3ee"
        }
      },
      boxShadow: {
        glow: "0 0 60px rgba(139, 92, 246, 0.22)"
      }
    }
  },
  plugins: []
};

export default config;
