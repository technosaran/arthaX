# arthaX Model Context Protocol (MCP) Server

The **arthaX MCP Server** connects conversational AI assistants (Muse, Claude Desktop, Cursor, Antigravity) directly to your arthaX sovereign wealth & personal finance workspace. Agents can perform full-spectrum operations across every domain: log/edit/delete expenses, incomes, and transfers (by account ID or account name), manage accounts, budgets, goals, recurring bills/SIPs, family allowances, loans, fixed deposits, real estate/insurance/retirement vault, vehicles, stocks, mutual funds, bullion, bonds, F&O, forex, classification rules, double-entry ledger journals, reconciliation, tax analysis, and What-If simulations.

---

## Two Connection Modes

### 1. Remote HTTP Connection (Recommended for All Users)
Zero database keys, zero local files needed. Any logged-in user can connect directly over secure HTTPS using their personal session token.

- **URL:** `https://your-domain.com/api/v1/mcp`
- **Headers:**
  ```json
  {
    "Authorization": "Bearer <YOUR_ARTHAX_SESSION_TOKEN>"
  }
  ```

In the arthaX Web UI, open **Settings → Integrations → AI Assistant (MCP)** and click **"Copy Configuration"** to copy your pre-authenticated configuration.

### 2. Local Stdio Connection (For Developers / Self-Hosting)
> **Security Warning:** `SUPABASE_SERVICE_ROLE_KEY` bypasses PostgreSQL Row-Level Security (RLS). Never commit it, store it in synced cloud configs, or use local stdio mode on shared/untrusted machines. Prefer the authenticated Remote HTTP endpoint above whenever possible.

```bash
npm run mcp
```

---

## Available MCP Tools (39 Tools)

### Wealth, Analytics & Advisory
| Tool Name | Description |
|---|---|
| `get_net_worth` | Comprehensive net worth across liquid cash, investments, and liabilities (INR / USD). |
| `get_dashboard_summary` | Monthly cashflow summary, accounts, goals, and recent transactions. |
| `get_cash_flow_forecast` | Historical burn rate, net savings, liquidity runway, and upcoming recurring commitments. |
| `get_money_insights` | Category & merchant spending breakdown, monthly trends, and insight callouts. |
| `get_financial_calendar` | Upcoming EMIs, CC due dates, bills, SIPs, FD/bond maturities, renewals, and tax deadlines. |
| `get_passive_income_summary` | Confirmed dividends, interest/coupons, rental income, and annual passive income run-rate. |
| `get_tax_analysis` | Realized capital gains (LTCG/STCG), F&O income, estimated tax + cess, and 80C/80D/24b deductions. |
| `ask_financial_advisor` | Natural-language financial Q&A (RAG) and deterministic What-If scenario simulations. |

### Transactions & Ledger
| Tool Name | Description |
|---|---|
| `query_transactions` | Search/filter expenses, incomes, and transfers by type, account, category, month, keyword, or date range. |
| `record_expense` | Atomically log an expense (supports `accountId` or `accountName`, splits, refunds, tags). |
| `record_income` | Atomically log income (supports `accountId` or `accountName`, frequency, tags). |
| `record_transfer` | Atomically transfer funds between two accounts (supports account IDs or names). |
| `update_transaction` | Atomically edit an existing expense or income and update account balance & ledger journal. |
| `delete_transaction` | Atomically delete/reverse an expense, income, or transfer and restore balances. |
| `manage_classification_rules` | List, create, delete auto-classification rules, or run bulk reclassification (`reclassify_all`). |
| `manage_ledger_journals` | Inspect double-entry journals & trial balance, or post balanced manual journals. |
| `manage_reconciliation` | List reconciliation issues, trigger a scan (`refresh`), or approve/resolve/dismiss issues. |

### Accounts, Budgets, Goals, Recurring & Family
| Tool Name | Description |
|---|---|
| `list_accounts` | List bank accounts, credit cards, wallets, and investment accounts with asset/liability totals. |
| `create_account` | Create a new bank account, credit card, wallet, or investment account. |
| `update_account` | Rename accounts, adjust balances (`credit`/`debit`/`set`), or update credit card limits & due dates. |
| `delete_account` | Remove an account (supports `force=true` when linked transfers/statements exist). |
| `get_budget_status` | Inspect monthly category budgets, spending, remaining room, and over-budget alerts. |
| `manage_budget` | Create, batch-create, update, or delete budgets. |
| `list_goals` | List financial/family goals with progress %, priority, and status. |
| `manage_goal` | Create, update, deposit/withdraw contributions, or delete a goal. |
| `list_recurring_rules` | List active or all recurring bills, EMIs, SIPs, and income/transfer schedules. |
| `manage_recurring_rule` | Create, update, toggle active state, execute (`run_now`), or delete a recurring rule. |
| `manage_family` | List/create/update/delete family members and log or assign family support transfers. |

### Investments, Debt & Wealth Vault
| Tool Name | Description |
|---|---|
| `get_portfolio_holdings` | Granular holdings across stocks, mutual funds, bullion, bonds, and crypto. |
| `manage_loans` | List, create, update, or delete loans with amortization & EMI calculation. |
| `manage_fixed_deposits` | List, create, update, or delete FDs with maturity & premature withdrawal estimates. |
| `manage_wealth_vault` | Manage Real Estate properties, Insurance policies, and Retirement accounts (EPF/PPF/NPS/VPF). |
| `manage_vehicles` | List, create, update, or delete vehicles with depreciation modeling. |
| `manage_stocks` | Buy stocks, log corporate actions/sells (`SELL`, `DIVIDEND`, `BONUS`, `SPLIT`, etc.), update/delete holdings. |
| `manage_mutual_funds` | Buy/start SIP, log redemptions/switches/dividends, update/delete holdings, list transactions. |
| `manage_bullion` | Add gold/silver holdings, log BUY/SELL transactions, update/delete holdings. |
| `manage_bonds` | Add bond/SGB holdings, log BUY/SELL/COUPON_PAYOUT/MATURITY_REDEMPTION, update/delete holdings. |
| `manage_fno_positions` | List F&O positions & Greeks/charges, open CE/PE/FUT positions, square off, or update targets/LTP. |
| `manage_forex_positions` | List Forex positions with live FX valuations, open, square off, update, or delete positions. |

---

## Resources (Read-Only URIs)

- `arthax://portfolio/summary` — Real-time net worth and asset class valuation summary.
- `arthax://accounts` — Active bank accounts, credit cards, and wallets.
- `arthax://budgets` — Current monthly budget limits and utilization.
- `arthax://dashboard` — Monthly dashboard overview and recent activity.
- `arthax://goals` — Financial goals and progress summary.
- `arthax://recurring` — Active recurring schedules.
- `arthax://calendar` — 90-day upcoming financial calendar.
- `arthax://taxonomy/categories` — Master expense category taxonomy.

---

## Prompts

1. `financial_health_audit` — End-to-end diagnostic of liquidity, debt, budgets, goals, and allocation.
2. `portfolio_risk_rebalance` — Multi-asset allocation vs target equity weight with tax awareness.
3. `monthly_close_and_reconcile` — Month-end review of cashflow, budgets, calendar, and reconciliation.
4. `log_financial_entry` — Guided workflow to log any transaction or investment accurately.

---

## Verification & Testing

```bash
npx vitest run tests/mcp/
npm run typecheck
```
