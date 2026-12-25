import { useEffect, useState } from "react";
import { getBrowserTimeZone, getBrowserTimeZoneOffsetMinutes, getLocalDayKey } from "../lib/timezone";

function readDay(now: Date) {
  const timeZone = getBrowserTimeZone() ?? undefined;
  const tzOffsetMinutes = getBrowserTimeZoneOffsetMinutes(now);
  const todayKey = getLocalDayKey({ timeZone, offsetMinutes: tzOffsetMinutes, date: now });
  return { now, todayKey, timeZone, tzOffsetMinutes };
}

export function useDashboardDay(mockNow: Date | null) {
  const [day, setDay] = useState(() => readDay(mockNow ?? new Date()));

  useEffect(() => {
    if (mockNow) return;
    let timer: number;
    function checkDay() {
      window.clearTimeout(timer);
      const next = readDay(new Date());
      setDay((prev) =>
        prev.todayKey === next.todayKey &&
        prev.timeZone === next.timeZone &&
        prev.tzOffsetMinutes === next.tzOffsetMinutes
          ? prev
          : next,
      );
      // Local calendar arithmetic also covers 23- and 25-hour days.
      const midnight = new Date(next.now);
      midnight.setHours(24, 0, 0, 0);
      timer = window.setTimeout(checkDay, Math.max(1, midnight.getTime() - Date.now()));
    }
    checkDay();
    window.addEventListener("focus", checkDay);
    window.addEventListener("pageshow", checkDay);
    document.addEventListener("visibilitychange", checkDay);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("focus", checkDay);
      window.removeEventListener("pageshow", checkDay);
      document.removeEventListener("visibilitychange", checkDay);
    };
  }, [mockNow]);

  return day;
}
