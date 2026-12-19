import { describe, expect, it } from "vitest";
import { parseLearnCommand } from "../learnCommand";

describe("learning commands", () => {
  it.each(["/learn", " /LEARN 42 ", "/learn apply: 5", "/learn:collect 10", "/learn collect", "/learn collect 0"])(
    "recognizes %s",
    (message) => expect(parseLearnCommand(message)).toBe("learn"),
  );

  it.each(["/learning", "/learned", "/learn-more", "we should /learn", "/learn💡"])(
    "leaves %s in ordinary chat",
    (message) => expect(parseLearnCommand(message)).toBeNull(),
  );

  it.each(["/learn:", "/learn off", "/learn HELP", "/learn 3 4", "/learn::apply", "/learn collect:5"])(
    "rejects %s",
    (message) => expect(parseLearnCommand(message)).toBe("invalid"),
  );
});
