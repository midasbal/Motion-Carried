// A refusal core words as a plain sentence about what a person typed is a usage error here.
import { InputRefused } from "@motion-carried/core";
import { UsageError } from "./args.js";

/** The same function, with core's input refusal turned into a usage error. */
export function usage<A extends unknown[], R>(f: (...args: A) => R): (...args: A) => R {
  return (...args: A): R => {
    try {
      return f(...args);
    } catch (e) {
      if (e instanceof InputRefused) throw new UsageError(e.message);
      throw e;
    }
  };
}
