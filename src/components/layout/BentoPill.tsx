import { createContext, useContext, type ReactNode } from "react";
import { motion } from "framer-motion";
import type { VisualStyle } from "../../types/dashboard";

export const BENTO_SPRING = {
  type: "spring",
  stiffness: 420,
  damping: 28,
} as const;

interface BentoThemeTokens {
  outerDock: string;
  nestedCapsule: string;
  nestedCapsuleActive: string;
  handleBar: string;
  popover: string;
  subSurface: string;
  mutedText: string;
  secondaryText: string;
  divider: string;
  input: string;
}

const THEME_TOKENS: Record<VisualStyle, BentoThemeTokens> = {
  dark: {
    outerDock:
      "rounded-full p-1.5 flex flex-wrap items-center justify-center gap-2.5 bg-zinc-950/80 backdrop-blur-2xl border border-white/12 shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] transition-colors duration-300",
    nestedCapsule:
      "rounded-full h-14 px-4 bg-white/[0.03] border border-white/[0.08] shadow-[inset_0_1px_0_rgba(255,255,255,0.08)] transition-colors duration-200 hover:border-white/20 hover:bg-white/[0.06]",
    nestedCapsuleActive: "border-white/25 bg-white/[0.08]",
    handleBar:
      "bg-zinc-950/80 backdrop-blur-2xl border-x border-b border-white/12 shadow-[inset_0_-1px_0_rgba(255,255,255,0.08)] hover:border-white/25 hover:bg-zinc-900/90",
    popover:
      "rounded-3xl bg-zinc-950/80 backdrop-blur-xl border border-white/10 shadow-[inset_0_1px_0_rgba(255,255,255,0.12)]",
    subSurface: "border-white/[0.08] bg-white/[0.04]",
    mutedText: "text-zinc-400",
    secondaryText: "text-zinc-300",
    divider: "bg-white/10",
    input:
      "border-white/10 bg-white/5 text-white placeholder:text-zinc-500 focus:border-white/25",
  },
  "clear-glass": {
    outerDock:
      "rounded-full p-1.5 flex flex-wrap items-center justify-center gap-2.5 bg-zinc-950/[0.16] backdrop-blur-md backdrop-saturate-150 border border-white/[0.18] shadow-[inset_0_1px_0_rgba(255,255,255,0.22),inset_0_-1px_0_rgba(255,255,255,0.06)] [text-shadow:0_1px_2px_rgba(0,0,0,0.45)] transition-colors duration-300",
    nestedCapsule:
      "rounded-full h-14 px-4 bg-white/[0.025] border border-white/[0.12] shadow-[inset_0_1px_0_rgba(255,255,255,0.14)] transition-colors duration-200 hover:border-white/25 hover:bg-white/[0.06]",
    nestedCapsuleActive: "border-white/30 bg-white/[0.09]",
    handleBar:
      "bg-zinc-950/[0.22] backdrop-blur-md backdrop-saturate-150 border-x border-b border-white/[0.18] shadow-[inset_0_-1px_0_rgba(255,255,255,0.06)] hover:border-white/30 hover:bg-zinc-950/[0.34]",
    popover:
      "rounded-3xl bg-zinc-950/[0.34] backdrop-blur-xl backdrop-saturate-150 border border-white/[0.18] shadow-[inset_0_1px_0_rgba(255,255,255,0.22),inset_0_-1px_0_rgba(255,255,255,0.06)] [text-shadow:0_1px_2px_rgba(0,0,0,0.4)]",
    subSurface: "border-white/[0.12] bg-white/[0.05]",
    mutedText: "text-zinc-300/75",
    secondaryText: "text-zinc-100/90",
    divider: "bg-white/[0.14]",
    input:
      "border-white/[0.16] bg-white/[0.07] text-white placeholder:text-zinc-300/60 focus:border-white/35",
  },
};

const BentoThemeContext = createContext<VisualStyle>("dark");

export function BentoThemeProvider({
  style,
  children,
}: {
  style: VisualStyle;
  children: ReactNode;
}) {
  return (
    <BentoThemeContext.Provider value={style}>
      {children}
    </BentoThemeContext.Provider>
  );
}

export function useBentoTheme(): {
  visualStyle: VisualStyle;
  tokens: BentoThemeTokens;
} {
  const visualStyle = useContext(BentoThemeContext);
  return {
    visualStyle,
    tokens: THEME_TOKENS[visualStyle],
  };
}

interface BentoPillProps {
  children: ReactNode;
  className?: string;
}

/**
 * Nested stadium sub-module capsule with Framer Motion spring hover elevation.
 */
export function BentoPill({ children, className = "" }: BentoPillProps) {
  const { tokens } = useBentoTheme();

  return (
    <motion.div
      whileHover={{ y: -1, scale: 1.01 }}
      transition={BENTO_SPRING}
      className={`${tokens.nestedCapsule} flex items-center text-zinc-100 ${className}`}
    >
      {children}
    </motion.div>
  );
}
