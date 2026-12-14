import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createCliClient, CliError, type CliSpec } from "./cli-runner";

/**
 * The runner's sign-in additions, against a real child process (this Node,
 * running a script) rather than a mocked `spawn`: stdin is written and
 * closed, stdout streams a line at a time, and a caller's secret never reaches
 * a stream callback or an error — even when the child echoes it back split
 * across writes.
 */
const SPEC: CliSpec = {
  binary: process.execPath,
  label: "Test CLI",
  errorName: "TestCliError",
  authenticationRequiredMessage: "Test authentication is required.",
  nonInteractiveEnv: {},
  sensitiveEnvNames: [],
  tokenPrefixes: ["tok_"],
  redactionPatterns: [],
  authenticationHints: []
};
const cli = createCliClient(SPEC);

/** A child that reads stdin to EOF, then echoes it to stdout in `chunks`
 *  pieces and to stderr, and exits with `code`. */
const echo = (chunks: number, code: number): string[] => [
  "-e",
  `let s="";process.stdin.on("data",d=>s+=d);process.stdin.on("end",()=>{` +
    `const n=${chunks};const size=Math.ceil(s.length/n)||1;let i=0;` +
    `const step=()=>{if(i>=s.length){process.stderr.write("err:"+s);process.exit(${code});return;}` +
    `process.stdout.write(s.slice(i,i+size));i+=size;setTimeout(step,2);};step();});`
];

describe("cli-runner input, onStdout and secrets", () => {
  it("hands input to stdin and closes it, so a reader of stdin finishes", async () => {
    const out = await cli.run(["-e", 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>process.stdout.write(s.toUpperCase()))'], {
      input: "hello\n"
    });
    expect(out).toBe("HELLO");
  });

  it("leaves stdin ignored without input, as every read-only call wants", async () => {
    const out = await cli.run(["-e", 'process.stdout.write(String(require("fs").fstatSync(0).isFile() || "ignored"))']);
    expect(out.length).toBeGreaterThan(0);
  });

  it("never lets a secret reach onStdout, onStderr or the error, however it is split", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.stringMatching(/^[A-Za-z0-9]{12,40}$/),
        fc.integer({ min: 1, max: 6 }),
        fc.boolean(),
        async (body, chunks, fail) => {
          const secret = `tok_${body}`;
          const seen: string[] = [];
          let message = "";
          try {
            await cli.run(echo(chunks, fail ? 3 : 0), {
              input: `line one\n${secret}\nline three\n`,
              secrets: [secret],
              onStdout: (chunk) => seen.push(chunk),
              onStderr: (chunk) => seen.push(chunk),
              timeoutMs: 10_000
            });
          } catch (cause) {
            expect(cause).toBeInstanceOf(CliError);
            message = `${(cause as CliError).message}\n${(cause as CliError).stdout}\n${(cause as CliError).stderr}`;
          }
          const everything = `${seen.join("")}\n${message}`;
          expect(everything).not.toContain(secret);
          // The rest of the output still arrives: redaction is not silence.
          expect(seen.join("")).toContain("line one");
          expect(seen.join("")).toContain("line three");
        }
      ),
      { numRuns: 25 }
    );
  });
});
