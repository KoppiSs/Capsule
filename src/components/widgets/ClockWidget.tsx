import { useEffect, useState } from "react";
import { BentoPill, useBentoTheme } from "../layout/BentoPill";

interface ClockWidgetProps {
  use24HourClock: boolean;
}

export function ClockWidget({ use24HourClock }: ClockWidgetProps) {
  const { tokens } = useBentoTheme();
  const [now, setNow] = useState<Date>(() => new Date());

  useEffect(() => {
    const id = window.setInterval(() => setNow(new Date()), 1000);
    return () => window.clearInterval(id);
  }, []);

  const timeString = now.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: !use24HourClock,
  });

  const weekdayString = now.toLocaleDateString("en-US", { weekday: "long" });
  const monthDayString = now.toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
  });

  return (
    <BentoPill className="shrink-0 gap-3">
      <span className="-translate-y-[1.5px] text-2xl leading-none font-semibold tracking-tight tabular-nums text-white">
        {timeString}
      </span>

      <div className="flex -translate-y-[0.5px] flex-col gap-0.5 leading-none">
        <span className={`text-[11px] font-medium ${tokens.secondaryText}`}>
          {weekdayString},
        </span>
        <span className={`text-[11px] font-medium ${tokens.mutedText}`}>
          {monthDayString}
        </span>
      </div>
    </BentoPill>
  );
}
