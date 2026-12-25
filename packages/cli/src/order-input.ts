// The times and names of a standing order are read by core (one reader for the command line and
// the web app); here a refusal is a usage error.
import {
  parseDuration as coreParseDuration,
  parseUtcTime as coreParseUtcTime,
  defaultOrderName,
  FIRST_IN_EXPECT,
  firstDateText,
} from "@motion-carried/core";
import { usage } from "./input.js";

export { defaultOrderName, FIRST_IN_EXPECT, firstDateText };

/** "30d", "12h", "90m", "45s", "2w": a whole number and one unit, in seconds. */
export const parseDuration = usage(coreParseDuration);

/** "2027-01-03", "2027-01-03T09:00" or "2027-01-03T09:00:30", in UTC, as seconds since 1970. */
export const parseUtcTime = usage(coreParseUtcTime);
