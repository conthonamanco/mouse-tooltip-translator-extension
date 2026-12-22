// no network - how translateCaller recovers from failing engines, and what the
// translation cache may (not) reuse
const calls = [];
const mockDown = new Set(); // engines that currently fail

jest.mock("/src/translator/index.js", () => {
  const make = (name) => ({
    translate: async (text, sourceLang, targetLang, settings) => {
      calls.push(name);
      if (mockDown.has(name)) return undefined;
      return {
        targetText: `${name}${settings.llmModel || ""}(${text})`,
        sourceLang: "en",
        targetLang,
      };
    },
  });
  return {
    __esModule: true,
    default: {
      google: make("google"),
      bing: make("bing"),
      localLlm: make("localLlm"),
    },
  };
});

const base = {
  fallbackTranslatorEngine: "true",
  tooltipWordDictionary: "false",
};
const MINUTE = 1000 * 60;
let run;
let now;

beforeEach(() => {
  jest.resetModules(); // fresh cooldowns and cache
  const { translate } = require("../src/translator/translateCaller.js");
  run = (text, engine, setting = {}) =>
    translate(
      { text, sourceLang: "auto", targetLang: "vi", reverseLang: "null", engine },
      { ...base, ...setting }
    );
  calls.length = 0;
  mockDown.clear();
  now = 1700000000000;
  jest.spyOn(Date, "now").mockImplementation(() => now);
});
afterEach(() => jest.restoreAllMocks());

test("translating during a cooldown does not extend it", async () => {
  mockDown.add("google");
  expect((await run("a", "google")).targetText).toBe("bing(a)");
  mockDown.clear();
  for (let i = 0; i < 50; i++) {
    now += MINUTE;
    await run(`word ${i}`, "google");
  }
  now += 11 * MINUTE; // 61 minutes after the only real failure
  expect((await run("b", "google")).targetText).toBe("google(b)");
});

test("works again right after a network outage", async () => {
  mockDown.add("google").add("bing");
  expect((await run("a", "google")).isBroken).toBe(true);
  mockDown.clear();
  expect((await run("b", "google")).isBroken).toBeUndefined();
});

test("a failing LLM falls back and is retried after a minute", async () => {
  mockDown.add("localLlm");
  expect((await run("a", "localLlm")).targetText).toBe("google(a)");
  mockDown.clear();
  expect((await run("b", "localLlm")).targetText).toBe("google(b)");
  now += MINUTE + 1;
  expect((await run("c", "localLlm")).targetText).toBe("localLlm(c)");
});

test("switching the LLM model does not reuse the old model's answer", async () => {
  const first = await run("a", "localLlm", { llmModel: "X" });
  const second = await run("a", "localLlm", { llmModel: "Y" });
  expect([first.targetText, second.targetText]).toEqual([
    "localLlmX(a)",
    "localLlmY(a)",
  ]);
});

test("equal texts are requested once, failures are not cached", async () => {
  await Promise.all([run("a", "google"), run("a", "google")]);
  await run("a", "google");
  expect(calls).toEqual(["google"]);

  mockDown.add("google").add("bing");
  await run("z", "google");
  mockDown.clear();
  expect((await run("z", "google")).targetText).toMatch(/\(z\)$/);
});
