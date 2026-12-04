import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  createDocsWorld,
  DOCS_AUTHOR,
  DOCS_COLLEAGUE,
  type DocsWorld
} from "./docs-world";

/**
 * The docs world, extended for the printed-portfolio captures
 * (`portfolio-shots.spec.ts`). Everything here is still real git on invented
 * repositories; nothing comes from the machine that runs it.
 *
 * What it adds to `createDocsWorld()`:
 * - `openclaw` is replaced by `acme-mobile`, so every name in frame is invented;
 * - neighbour worktrees are moved onto their re-authored root, so no row is
 *   attributed to the sandbox's test identity;
 * - `checkout-service`, and a few commits that mention "checkout", so one
 *   palette query finds a repository, a worktree, a branch, commits and files;
 * - `agent/cart-rounding`, a linked worktree of `acme-web` stopped on the first
 *   of three rebase steps with one conflicted path.
 */

type Identity = { name: string; email: string };

const BASE_TIME = Date.now();

function runGit(who: Identity, cwd: string, args: string[], daysAgo?: number): string {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_AUTHOR_NAME: who.name,
    GIT_AUTHOR_EMAIL: who.email,
    GIT_COMMITTER_NAME: who.name,
    GIT_COMMITTER_EMAIL: who.email
  };
  if (daysAgo !== undefined) {
    const when = new Date(BASE_TIME - daysAgo * 86_400_000).toISOString();
    env.GIT_AUTHOR_DATE = when;
    env.GIT_COMMITTER_DATE = when;
  }
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}

function commitBy(
  who: Identity,
  cwd: string,
  file: string,
  message: string,
  daysAgo: number,
  body: string
): void {
  const target = join(cwd, file);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, body);
  runGit(who, cwd, ["add", "-A"]);
  runGit(who, cwd, ["commit", "-m", message], daysAgo);
}

export type PortfolioWorld = DocsWorld & {
  /** Branch of the worktree that is stopped mid-rebase. */
  rebasingBranch: string;
  /** The path that conflicts on the first rebase step. */
  conflictedPath: string;
};

export function createPortfolioWorld(): PortfolioWorld {
  const world = createDocsWorld();
  try {
    const { box } = world;
    const base = dirname(box.reposDir);
    const repoPath = (name: string): string => join(box.reposDir, name);
    const worktreePath = (name: string, slug: string): string =>
      join(base, "worktrees", name, slug);

    // 1. No real project's name in frame.
    rmSync(repoPath("openclaw"), { recursive: true, force: true });
    rmSync(join(base, "worktrees", "openclaw"), { recursive: true, force: true });
    const mobile = box.makeRepo("acme-mobile");
    runGit(DOCS_AUTHOR, mobile.path, ["commit", "--amend", "--no-edit", "--reset-author"], 8);
    const gateway = mobile.addWorktree("fix/gateway-timeout");
    commitBy(DOCS_AUTHOR, gateway, "app/net/gateway.ts", "Retry the gateway once on timeout", 2,
      "export const GATEWAY_RETRIES = 1;\n");

    // 2. Neighbour worktrees were cut before their root was re-authored, so
    //    they still sit on the sandbox's own root commit. Move them over.
    runGit(DOCS_AUTHOR, worktreePath("acme-api", "feat-rate-limits"), ["reset", "--hard", "main"]);
    runGit(DOCS_AUTHOR, worktreePath("billing-service", "fix-invoice-rounding"), ["reset", "--hard", "main"]);
    commitBy(DOCS_AUTHOR, worktreePath("acme-api", "feat-rate-limits"), "src/middleware/rate-limit.ts",
      "Rate-limit the checkout endpoint", 4, "export const CHECKOUT_RPM = 120;\n");
    commitBy(DOCS_COLLEAGUE, worktreePath("billing-service", "fix-invoice-rounding"), "src/invoice/round.ts",
      "Round invoice lines half-even", 5, "export const ROUNDING = \"half-even\";\n");

    // 3. One more repository, so "checkout" also finds a repository row.
    const checkout = box.makeRepo("checkout-service");
    runGit(DOCS_AUTHOR, checkout.path, ["commit", "--amend", "--no-edit", "--reset-author"], 15);
    const idem = checkout.addWorktree("fix/idempotency-keys");
    commitBy(DOCS_AUTHOR, idem, "src/checkout/idempotency.ts", "Reject replayed checkout requests", 5,
      "export const IDEMPOTENCY_TTL_S = 86_400;\n");

    // 4. acme-web: history on main that the agent's branch will collide with.
    const web = repoPath(world.primary);

    commitBy(DOCS_COLLEAGUE, web, "src/checkout/button.tsx", "Fix the checkout button focus ring", 9, [
      "type Props = { onCheckout: () => void };",
      "",
      "export function CheckoutButton({ onCheckout }: Props) {",
      "  return (",
      "    <button className=\"checkout-button\" onClick={onCheckout}>",
      "      Check out",
      "    </button>",
      "  );",
      "}",
      ""
    ].join("\n"));
    commitBy(DOCS_AUTHOR, web, "src/cart/totals.ts", "Add the cart totals module", 8,
      "export function lineTotal(price: number, qty: number): number {\n  return price * qty;\n}\n" +
      "\nexport function cartSubtotal(lines: { price: number; qty: number }[]): number {\n  let subtotal = 0;\n  for (const line of lines) subtotal += lineTotal(line.price, line.qty);\n  return subtotal;\n}\n");
    runGit(DOCS_AUTHOR, web, ["push", "origin", "main"]);

    // The branch behind the open pull request gets real file bodies, so its
    // diff reads as work rather than as one-line placeholders.
    const redesign = worktreePath(world.primary, "feat-checkout-redesign");
    runGit(DOCS_AUTHOR, redesign, ["merge", "--no-ff", "main", "-m", "Merge main into feat/checkout-redesign"], 1.6);
    commitBy(DOCS_AUTHOR, redesign, "src/checkout/totals.ts", "Compute totals from line items", 1.5, [
      "import type { LineItem } from \"./types\";",
      "",
      "export type Totals = { subtotal: number; tax: number; total: number };",
      "",
      "/** Sums in integer minor units, so no total ever drifts by a cent. */",
      "export function computeTotals(items: LineItem[], taxRate: number): Totals {",
      "  const subtotal = items.reduce((sum, item) => sum + item.unitPrice * item.quantity, 0);",
      "  const tax = Math.round(subtotal * taxRate);",
      "  return { subtotal, tax, total: subtotal + tax };",
      "}",
      ""
    ].join("\n"));
    commitBy(DOCS_AUTHOR, redesign, "src/checkout/types.ts", "Describe a cart line item", 1.4, [
      "export type LineItem = {",
      "  sku: string;",
      "  name: string;",
      "  /** Integer minor units: cents, pence. */",
      "  unitPrice: number;",
      "  quantity: number;",
      "};",
      ""
    ].join("\n"));
    commitBy(DOCS_AUTHOR, redesign, "src/checkout/summary.tsx", "Show line items in the order summary", 1, [
      "import { computeTotals } from \"./totals\";",
      "import type { LineItem } from \"./types\";",
      "import { formatMoney } from \"../lib/money\";",
      "",
      "type Props = { items: LineItem[]; taxRate: number; currency: string };",
      "",
      "export function OrderSummary({ items, taxRate, currency }: Props) {",
      "  const totals = computeTotals(items, taxRate);",
      "  return (",
      "    <section className=\"order-summary\" aria-label=\"Order summary\">",
      "      <ul>",
      "        {items.map((item) => (",
      "          <li key={item.sku}>",
      "            <span>{item.name} × {item.quantity}</span>",
      "            <span>{formatMoney(item.unitPrice * item.quantity, currency)}</span>",
      "          </li>",
      "        ))}",
      "      </ul>",
      "      <dl>",
      "        <dt>Subtotal</dt>",
      "        <dd>{formatMoney(totals.subtotal, currency)}</dd>",
      "        <dt>Tax</dt>",
      "        <dd>{formatMoney(totals.tax, currency)}</dd>",
      "        <dt>Total</dt>",
      "        <dd>{formatMoney(totals.total, currency)}</dd>",
      "      </dl>",
      "    </section>",
      "  );",
      "}",
      ""
    ].join("\n"));
    commitBy(DOCS_AUTHOR, redesign, "src/checkout/totals.test.ts", "Test totals against rounding edge cases", 0.5, [
      "import { computeTotals } from \"./totals\";",
      "",
      "const item = (unitPrice: number, quantity: number) => ({ sku: \"sku\", name: \"Item\", unitPrice, quantity });",
      "",
      "test(\"rounds tax once, on the subtotal\", () => {",
      "  expect(computeTotals([item(333, 3)], 0.0725)).toEqual({ subtotal: 999, tax: 72, total: 1071 });",
      "});",
      "",
      "test(\"an empty cart totals zero\", () => {",
      "  expect(computeTotals([], 0.0725)).toEqual({ subtotal: 0, tax: 0, total: 0 });",
      "});",
      ""
    ].join("\n"));
    commitBy(DOCS_AUTHOR, redesign, "src/cart/totals.ts", "Fold the cart subtotal into one pass", 0.45,
      "export function lineTotal(price: number, qty: number): number {\n  return price * qty;\n}\n" +
      "\nexport function cartSubtotal(lines: { price: number; qty: number }[]): number {\n  return lines.reduce((subtotal, line) => subtotal + lineTotal(line.price, line.qty), 0);\n}\n");
    commitBy(DOCS_AUTHOR, redesign, "src/checkout/button.tsx", "Disable the checkout button while totals load", 0.4, [
      "type Props = { onCheckout: () => void; disabled?: boolean };",
      "",
      "export function CheckoutButton({ onCheckout, disabled = false }: Props) {",
      "  return (",
      "    <button className=\"checkout-button\" onClick={onCheckout} disabled={disabled} aria-busy={disabled}>",
      "      Check out",
      "    </button>",
      "  );",
      "}",
      ""
    ].join("\n"));


    const rebasingBranch = "agent/cart-rounding";
    const conflictedPath = "src/cart/totals.ts";
    const agentPath = worktreePath(world.primary, "agent-cart-rounding");
    mkdirSync(dirname(agentPath), { recursive: true });
    runGit(DOCS_AUTHOR, web, ["worktree", "add", "-b", rebasingBranch, agentPath]);
    commitBy(DOCS_AUTHOR, agentPath, conflictedPath, "Round line totals to cents", 0.3,
      "export function lineTotal(price: number, qty: number): number {\n  return Math.round(price * qty * 100) / 100;\n}\n" +
      "\nexport function cartSubtotal(lines: { price: number; qty: number }[]): number {\n  let subtotal = 0;\n  for (const line of lines) subtotal += lineTotal(line.price, line.qty);\n  return subtotal;\n}\n");
    commitBy(DOCS_AUTHOR, agentPath, "src/cart/tax.ts", "Add regional tax tables", 0.25,
      "export const TAX_RATES = { CA: 0.0725, NY: 0.04, TX: 0.0625 };\n");
    commitBy(DOCS_AUTHOR, agentPath, "src/cart/totals.test.ts", "Cover cart totals with table tests", 0.2,
      "import { lineTotal } from \"./totals\";\n\ntest(\"rounds to cents\", () => {\n  expect(lineTotal(0.1, 3)).toBe(0.3);\n});\n");

    commitBy(DOCS_COLLEAGUE, web, conflictedPath, "Store prices in integer minor units", 0.15,
      "export function lineTotal(priceMinor: number, qty: number): number {\n  return priceMinor * qty;\n}\n" +
      "\nexport function cartSubtotal(lines: { price: number; qty: number }[]): number {\n  let subtotal = 0;\n  for (const line of lines) subtotal += lineTotal(line.price, line.qty);\n  return subtotal;\n}\n");
    runGit(DOCS_AUTHOR, web, ["push", "origin", "main"]);

    // Expected to fail: the conflict on step 1 of 3 is the state to capture.
    try {
      runGit(DOCS_AUTHOR, agentPath, ["rebase", "main"]);
    } catch {
      /* stopped on the conflict */
    }
    const state = runGit(DOCS_AUTHOR, agentPath, ["status", "--porcelain"]);
    if (!state.includes(`UU ${conflictedPath}`)) {
      throw new Error(`portfolio world: expected a conflict on ${conflictedPath}, got:\n${state}`);
    }

    return { ...world, rebasingBranch, conflictedPath };
  } catch (err) {
    world.cleanup();
    throw err;
  }
}
