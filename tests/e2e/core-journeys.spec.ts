import { test, expect, type Page } from "@playwright/test";

const MOCK_BASE = `http://127.0.0.1:${process.env.E2E_MOCK_PORT || 4199}`;
const PRIMARY_EMAIL = "e2e.primary@arthax.test";
const PRIMARY_PASSWORD = "E2ePassword!2026";

async function signInUser(page: Page, email: string, password: string) {
  await page.goto("/login", { waitUntil: "networkidle" });
  await page.locator('form[data-hydrated="true"]').waitFor({ state: "attached", timeout: 25_000 });
  const submitBtn = page.locator('button[type="submit"]');
  await submitBtn.waitFor({ state: "visible", timeout: 15_000 });
  await expect(submitBtn).toBeEnabled({ timeout: 15_000 });

  const emailInput = page.locator('input[name="email"]');
  const passwordInput = page.locator('input[name="password"]');

  // Retry fill if Next.js Fast Refresh triggers a brief reload on cold dev navigation
  for (let attempt = 0; attempt < 3; attempt++) {
    await page.locator('form[data-hydrated="true"]').waitFor({ state: "attached", timeout: 15_000 });
    await emailInput.fill(email);
    await passwordInput.fill(password);
    const curEmail = await emailInput.inputValue().catch(() => "");
    const curPass = await passwordInput.inputValue().catch(() => "");
    if (curEmail === email && curPass === password) {
      break;
    }
    await page.waitForTimeout(300);
  }

  await expect(emailInput).toHaveValue(email);
  await expect(passwordInput).toHaveValue(password);
  await submitBtn.click();
  await page.waitForURL((url) => url.pathname === "/", { timeout: 25_000 });
}

test.describe("ArthaX Critical User Journeys & Multi-Tenant Isolation E2E", () => {
  test.beforeEach(async ({ request }) => {
    const resetRes = await request.post(`${MOCK_BASE}/__e2e/reset`);
    expect(resetRes.ok()).toBeTruthy();
  });

  test("enforces unauthenticated protections on /settings and /api/v1/accounts, and renders /login, /privacy, /terms cleanly", async ({
    page,
    request,
  }) => {
    const consoleErrors: string[] = [];
    page.on("pageerror", (err) => consoleErrors.push(err.message));

    const apiRes = await request.get("/api/v1/accounts");
    expect(apiRes.status()).toBe(401);

    await page.goto("/settings", { waitUntil: "load" });
    await expect(page).toHaveURL(/\/login/);

    for (const pubPath of ["/privacy", "/terms", "/login", "/"]) {
      const res = await page.goto(pubPath, { waitUntil: "load" });
      expect(res?.status()).toBe(200);
    }

    expect(consoleErrors).toEqual([]);
  });

  test("logs in primary user, verifies dashboard financial data consistency, navigates core modules, creates an expense, and checks mobile viewport", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const pageErrors: string[] = [];
    const server5xx: string[] = [];
    page.on("pageerror", (err) => pageErrors.push(err.message));
    page.on("response", (res) => {
      if (res.status() >= 500) {
        server5xx.push(`${res.status()} ${res.url()}`);
      }
    });

    await signInUser(page, PRIMARY_EMAIL, PRIMARY_PASSWORD);

    // Wait for dashboard data load (Net Worth & seeded primary cashflow visible)
    await expect(page.getByText(/HDFC Bank|Net Worth|Monthly Salary/i).first()).toBeVisible({
      timeout: 20_000,
    });

    // Verify seeded data consistency via API within authenticated browser session
    const dashData = await page.evaluate(async () => {
      const [accRes, txRes] = await Promise.all([
        fetch("/api/v1/accounts"),
        fetch("/api/v1/transactions"),
      ]);
      return {
        accStatus: accRes.status,
        txStatus: txRes.status,
        accounts: await accRes.json(),
        tx: await txRes.json(),
      };
    });
    expect(dashData.accStatus).toBe(200);
    expect(dashData.txStatus).toBe(200);
    expect(JSON.stringify(dashData.accounts)).toContain("HDFC Bank");

    const hdfcAccountId =
      (dashData.accounts?.data || dashData.accounts?.accounts || []).find(
        (a: { name?: string }) => a.name === "HDFC Bank"
      )?.id || null;

    // Create an expense through authenticated API & test Dashboard/Budgets/Goals/Family/Settings BFF flows
    const bffCheck = await page.evaluate(
      async ({ todayIso, accountId }) => {
        const currentMonth = todayIso.slice(0, 7);
        const expRes = await fetch("/api/v1/transactions", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "expense",
            title: "Playwright Coffee",
            amount: 250,
            category: "Food & Dining",
            account_id: accountId,
            date: todayIso,
          }),
        });
        const dashRes = await fetch(`/api/v1/dashboard?month=${currentMonth}`);
        const budCreateRes = await fetch("/api/v1/budgets", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            category: "E2E Travel",
            amount: 8000,
            period: "monthly",
            month_year: currentMonth,
            alert_threshold: 80,
          }),
        });
        const budCreateJson = await budCreateRes.json();
        const goalCreateRes = await fetch("/api/v1/goals", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            title: "E2E Emergency Reserve",
            target_amount: 100000,
            current_amount: 25000,
            category: "Emergency Fund",
            icon: "ShieldCheck",
          }),
        });
        const goalCreateJson = await goalCreateRes.json();
        const famRes = await fetch("/api/v1/family");
        const setRes = await fetch("/api/v1/user/settings");

        return {
          expStatus: expRes.status,
          dashStatus: dashRes.status,
          budStatus: budCreateRes.status,
          budId: budCreateJson?.data?.id || null,
          goalStatus: goalCreateRes.status,
          goalId: goalCreateJson?.data?.id || null,
          famStatus: famRes.status,
          setStatus: setRes.status,
        };
      },
      { todayIso: new Date().toISOString().slice(0, 10), accountId: hdfcAccountId }
    );
    expect(bffCheck.expStatus).toBe(201);
    expect(bffCheck.dashStatus).toBe(200);
    expect(bffCheck.budStatus).toBe(201);
    expect(bffCheck.goalStatus).toBe(201);
    expect(bffCheck.famStatus).toBe(200);
    expect(bffCheck.setStatus).toBe(200);

    // Walk across core tabs ensuring zero crashes or 5xx responses
    const tabs = [
      "accounts",
      "ledger",
      "expenses",
      "budgets",
      "goals",
      "stocks",
      "mutual-funds",
      "fno",
      "income",
      "family",
      "tax",
      "settings",
    ];
    for (const tab of tabs) {
      await page.goto(`/?tab=${tab}`, { waitUntil: "load" });
      await expect(page.locator("body")).toBeVisible();
      await page.waitForTimeout(300);
    }

    // Confirm newly created expense appears on reload in Ledger
    await page.goto("/?tab=ledger");
    await expect(page.getByText("Playwright Coffee").first()).toBeVisible({ timeout: 15_000 });

    // Responsive mobile viewport layout check (no severe horizontal overflow)
    await page.setViewportSize({ width: 390, height: 844 });
    await page.goto("/?tab=dashboard");
    await page.waitForTimeout(300);
    const overflow = await page.evaluate(() => {
      return document.documentElement.scrollWidth - window.innerWidth;
    });
    expect(overflow).toBeLessThanOrEqual(4);

    expect(pageErrors).toEqual([]);
    expect(server5xx).toEqual([]);
  });

  test("enforces strict tenant isolation between two signed-in users (User A vs User B)", async ({
    browser,
    request,
  }) => {
    const userBEmail = `userb.${Date.now()}@arthax.test`;
    const userBPassword = "SecondUserPass!2026";

    // Create distinct User B via mock Supabase signup endpoint
    const signupRes = await request.post(`${MOCK_BASE}/auth/v1/signup`, {
      data: {
        email: userBEmail,
        password: userBPassword,
        data: { full_name: "ArthaX Isolated User B" },
      },
    });
    expect(signupRes.ok()).toBeTruthy();

    const ctxB = await browser.newContext();
    const pageB = await ctxB.newPage();

    await signInUser(pageB, userBEmail, userBPassword);

    // User B must NOT see Primary User A's accounts, holdings, or expenses
    const apiB = await pageB.evaluate(async () => {
      const [accRes, txRes, stkRes] = await Promise.all([
        fetch("/api/v1/accounts"),
        fetch("/api/v1/transactions"),
        fetch("/api/v1/stocks/holdings"),
      ]);
      return {
        accounts: await accRes.text(),
        tx: await txRes.text(),
        stocks: await stkRes.text(),
      };
    });

    expect(apiB.accounts).not.toContain("ICICI Sapphiro Credit Card");
    expect(apiB.tx).not.toContain("DMart Monthly Groceries");
    expect(apiB.stocks).not.toContain("INFY");

    await ctxB.close();
  });

  test("verifies statement CSV reconciliation, SCANNED_PDF_OCR_UNAVAILABLE feedback, and approval-gated Tax Rules UI", async ({
    page,
  }) => {
    test.setTimeout(90_000);
    await signInUser(page, PRIMARY_EMAIL, PRIMARY_PASSWORD);

    // 1. Verify approval-gated Tax Rules UI
    await page.goto("/?tab=tax");
    const taxRulesTab = page.getByRole("tab", { name: /Tax Rules/i });
    await taxRulesTab.waitFor({ state: "visible", timeout: 25_000 });
    await taxRulesTab.click();
    await expect(page.getByText(/Approval Required/i).first()).toBeVisible({ timeout: 15_000 });
    await expect(page.getByRole("button", { name: /Check Official Tax Updates/i })).toBeVisible();

    // 2. Verify CSV statement upload succeeds and scanned PDF surfaces SCANNED_PDF_OCR_UNAVAILABLE
    const uploadOutcomes = await page.evaluate(async () => {
      const csvBody =
        "Date,Narration,Chq/Ref No,Value Dt,Withdrawal Amt,Deposit Amt,Closing Balance\n" +
        "2026-12-01,Salary Deposit,REF100,2026-12-01,,50000,150000\n" +
        "2026-12-02,E2E Grocery,REF101,2026-12-02,1200,,148800\n";
      const csvForm = new FormData();
      csvForm.append("file", new File([csvBody], "hdfc_e2e.csv", { type: "text/csv" }));
      const csvRes = await fetch("/api/v1/statements/upload", { method: "POST", body: csvForm });

      const scannedForm = new FormData();
      scannedForm.append(
        "file",
        new File(["%PDF-1.4\n%%EOF\n"], "scanned_bank.pdf", { type: "application/pdf" })
      );
      const pdfRes = await fetch("/api/v1/statements/upload", { method: "POST", body: scannedForm });

      return {
        csvStatus: csvRes.status,
        csvJson: await csvRes.json(),
        pdfStatus: pdfRes.status,
        pdfJson: await pdfRes.json(),
      };
    });

    expect(uploadOutcomes.csvStatus).toBe(200);
    expect(uploadOutcomes.csvJson?.success).toBe(true);
    expect(uploadOutcomes.pdfStatus).toBe(422);
    expect(uploadOutcomes.pdfJson?.code).toBe("SCANNED_PDF_OCR_UNAVAILABLE");
  });
});
