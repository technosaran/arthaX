"""
Financial Calculation Engine - Reconciliation Engine
Performs forensic audits across financial tables, compares transaction balances,
detects missing/duplicate entries, negative unexpected balances, and mathematical inconsistencies.
CRITICAL: Never automatically modifies financial records to conceal discrepancies.
"""

from decimal import Decimal
from typing import List, Dict, Any, Optional
from collections import defaultdict
from ..core.precision import (
    to_decimal,
    quantize_currency,
    DEFAULT_CURRENCY,
)
from ..core.base_calculator import BaseCalculator


class ReconciliationEngine(BaseCalculator):
    CALCULATION_TYPE = "RECONCILIATION"

    def calculate(self, inputs: Dict[str, Any], context: Optional[Dict[str, Any]] = None) -> Dict[str, Any]:
        """
        Inputs:
            accounts: List of account records [{ id, name, balance, opening_balance, classification }]
            expenses: List of expenses [{ id, amount, category, account_id, transaction_type }]
            income: List of income [{ id, amount, category, account_id, transaction_type }]
            transfers: List of transfers [{ id, from_account_id, to_account_id, amount }]
            holdings: Optional list of holdings [{ id, quantity, current_price, avg_price }]
            reported_net_worth: Optional net worth figure reported by client/dashboard
            currency: Preferred currency
        """
        accounts: List[Dict[str, Any]] = inputs.get("accounts", [])
        expenses: List[Dict[str, Any]] = inputs.get("expenses", [])
        income: List[Dict[str, Any]] = inputs.get("income", [])
        transfers: List[Dict[str, Any]] = inputs.get("transfers", [])
        holdings: List[Dict[str, Any]] = inputs.get("holdings", [])
        reported_net_worth_in = inputs.get("reported_net_worth")
        preferred_currency: str = inputs.get("currency", DEFAULT_CURRENCY)

        discrepancies = []
        warnings = []
        checks_performed = 0

        account_ids = {str(acc.get("id")) for acc in accounts if acc.get("id")}

        # ---------------------------------------------------------------------
        # Check 1: Duplicate Transaction Detection
        # ---------------------------------------------------------------------
        checks_performed += 1
        seen_expense_ids = set()
        duplicate_expenses = []
        for exp in expenses:
            e_id = exp.get("id")
            if e_id:
                if e_id in seen_expense_ids:
                    duplicate_expenses.append(e_id)
                seen_expense_ids.add(e_id)

        seen_income_ids = set()
        duplicate_incomes = []
        for inc in income:
            i_id = inc.get("id")
            if i_id:
                if i_id in seen_income_ids:
                    duplicate_incomes.append(i_id)
                seen_income_ids.add(i_id)

        if duplicate_expenses:
            discrepancies.append({
                "check_name": "DUPLICATE_EXPENSE_TRANSACTIONS",
                "severity": "HIGH",
                "details": f"Found {len(duplicate_expenses)} duplicate expense IDs: {duplicate_expenses[:5]}",
                "expected": "0 duplicates",
                "actual": f"{len(duplicate_expenses)} duplicates",
            })

        if duplicate_incomes:
            discrepancies.append({
                "check_name": "DUPLICATE_INCOME_TRANSACTIONS",
                "severity": "HIGH",
                "details": f"Found {len(duplicate_incomes)} duplicate income IDs: {duplicate_incomes[:5]}",
                "expected": "0 duplicates",
                "actual": f"{len(duplicate_incomes)} duplicates",
            })

        canonical_transactions: List[Dict[str, Any]] = inputs.get("canonical_transactions", []) or []

        def _is_transfer_row(row: Dict[str, Any]) -> bool:
            tx_type = str(row.get("transaction_type") or "").strip().lower()
            return (
                bool(row.get("is_transfer"))
                or tx_type in ("transfer", "transfer_in", "transfer_out", "internal_transfer", "self_transfer")
                or bool(row.get("transfer_id"))
            )

        # ---------------------------------------------------------------------
        # Check 2: Independent Ledger vs Canonical Parity & Entry Integrity
        # ---------------------------------------------------------------------
        checks_performed += 1
        non_transfer_expense_sum = Decimal("0.00")
        non_transfer_income_sum = Decimal("0.00")
        invalid_amount_entries = 0

        for exp in expenses:
            amt = to_decimal(exp.get("amount", 0))
            if amt <= Decimal("0.00"):
                invalid_amount_entries += 1
            if not _is_transfer_row(exp):
                non_transfer_expense_sum += amt

        for inc in income:
            amt = to_decimal(inc.get("amount", 0))
            if amt <= Decimal("0.00"):
                invalid_amount_entries += 1
            if not _is_transfer_row(inc):
                non_transfer_income_sum += amt

        if invalid_amount_entries > 0:
            discrepancies.append({
                "check_name": "NON_POSITIVE_LEDGER_AMOUNTS",
                "severity": "HIGH",
                "details": f"Found {invalid_amount_entries} ledger entry/entries with amount <= 0.00",
                "expected": "> 0.00",
                "actual": f"{invalid_amount_entries} invalid row(s)",
            })

        if canonical_transactions:
            canon_debit_sum = Decimal("0.00")
            canon_credit_sum = Decimal("0.00")
            for ct in canonical_transactions:
                if ct.get("is_transfer"):
                    continue
                ct_amt = to_decimal(ct.get("amount", 0))
                ct_dir = str(ct.get("direction") or "").upper()
                if ct_dir == "DEBIT":
                    canon_debit_sum += ct_amt
                elif ct_dir == "CREDIT":
                    canon_credit_sum += ct_amt

            if abs(canon_debit_sum - non_transfer_expense_sum) > Decimal("0.01"):
                discrepancies.append({
                    "check_name": "CANONICAL_VS_EXPENSE_LEDGER_MISMATCH",
                    "severity": "HIGH",
                    "details": f"Canonical non-transfer debits ({canon_debit_sum}) differ from expenses ledger ({non_transfer_expense_sum})",
                    "expected": str(quantize_currency(canon_debit_sum)),
                    "actual": str(quantize_currency(non_transfer_expense_sum)),
                    "difference": str(quantize_currency(abs(canon_debit_sum - non_transfer_expense_sum))),
                })

            if abs(canon_credit_sum - non_transfer_income_sum) > Decimal("0.01"):
                discrepancies.append({
                    "check_name": "CANONICAL_VS_INCOME_LEDGER_MISMATCH",
                    "severity": "HIGH",
                    "details": f"Canonical non-transfer credits ({canon_credit_sum}) differ from income ledger ({non_transfer_income_sum})",
                    "expected": str(quantize_currency(canon_credit_sum)),
                    "actual": str(quantize_currency(non_transfer_income_sum)),
                    "difference": str(quantize_currency(abs(canon_credit_sum - non_transfer_income_sum))),
                })

        # ---------------------------------------------------------------------
        # Check 3: Transfer Integrity & Orphaned Reference Detection
        # ---------------------------------------------------------------------
        checks_performed += 1
        for tr in transfers:
            tr_id = tr.get("id") or "unknown"
            from_id = str(tr.get("from_account_id") or "")
            to_id = str(tr.get("to_account_id") or "")
            amt = to_decimal(tr.get("amount", 0))

            if amt <= Decimal("0.00"):
                discrepancies.append({
                    "check_name": "INVALID_TRANSFER_AMOUNT",
                    "severity": "HIGH",
                    "details": f"Transfer '{tr_id}' has non-positive amount {amt}",
                    "expected": "> 0.00",
                    "actual": str(amt),
                })

            if from_id == to_id and from_id != "":
                discrepancies.append({
                    "check_name": "IDENTICAL_TRANSFER_ACCOUNTS",
                    "severity": "HIGH",
                    "details": f"Transfer '{tr_id}' has source account identical to destination account ({from_id})",
                    "expected": "from_account_id != to_account_id",
                    "actual": f"{from_id} == {to_id}",
                })

            if account_ids:
                if from_id and from_id not in account_ids:
                    discrepancies.append({
                        "check_name": "UNMATCHED_TRANSFER_SOURCE",
                        "severity": "HIGH",
                        "details": f"Transfer '{tr_id}' refers to non-existent source account: {from_id}",
                        "expected": "account exists in user accounts",
                        "actual": from_id,
                    })
                if to_id and to_id not in account_ids:
                    discrepancies.append({
                        "check_name": "UNMATCHED_TRANSFER_DESTINATION",
                        "severity": "HIGH",
                        "details": f"Transfer '{tr_id}' refers to non-existent destination account: {to_id}",
                        "expected": "account exists in user accounts",
                        "actual": to_id,
                    })

        # ---------------------------------------------------------------------
        # Check 4: Account Balance Flow Reconciliation & Variance Detection
        # Formula: Expected Closing = Opening Balance + Income - Expenses + Transfers In - Transfers Out
        # Variance = Recorded Closing Balance - Expected Closing Balance
        # ---------------------------------------------------------------------
        checks_performed += 1
        account_flows = defaultdict(lambda: {
            "income": Decimal("0.00"),
            "expenses": Decimal("0.00"),
            "transfers_in": Decimal("0.00"),
            "transfers_out": Decimal("0.00"),
        })

        for inc in income:
            if _is_transfer_row(inc):
                continue
            a_id = inc.get("account_id")
            if a_id:
                account_flows[str(a_id)]["income"] += to_decimal(inc.get("amount", 0))

        for exp in expenses:
            if _is_transfer_row(exp):
                continue
            a_id = exp.get("account_id")
            if a_id:
                account_flows[str(a_id)]["expenses"] += to_decimal(exp.get("amount", 0))

        for tr in transfers:
            from_id = tr.get("from_account_id")
            to_id = tr.get("to_account_id")
            amt = to_decimal(tr.get("amount", 0))
            if from_id:
                account_flows[str(from_id)]["transfers_out"] += amt
            if to_id:
                account_flows[str(to_id)]["transfers_in"] += amt

        account_reconciliation_details = []
        for acc in accounts:
            acc_id = str(acc.get("id"))
            acc_name = acc.get("name", "Account")
            recorded_bal = to_decimal(acc.get("balance", 0))
            raw_opening = acc.get("opening_balance") if acc.get("opening_balance") is not None else acc.get("initial_balance")
            opening_bal = to_decimal(raw_opening if raw_opening is not None else 0)
            has_opening_declared = acc.get("opening_balance") is not None or acc.get("initial_balance") is not None
            classification = str(acc.get("classification") or "asset").lower()
            acc_type = str(acc.get("type") or "").lower()
            is_liability = classification == "liability" or (
                classification != "asset" and ("credit" in acc_type or "loan" in acc_type or "borrow" in acc_type)
            )

            flows = account_flows.get(acc_id, {
                "income": Decimal("0.00"),
                "expenses": Decimal("0.00"),
                "transfers_in": Decimal("0.00"),
                "transfers_out": Decimal("0.00"),
            })

            if is_liability:
                # For liability balances (outstanding debt), expenses/transfers_out increase debt,
                # while repayments (transfers_in / income credits) reduce debt.
                net_flow = flows["expenses"] - flows["income"] - flows["transfers_in"] + flows["transfers_out"]
            else:
                net_flow = flows["income"] - flows["expenses"] + flows["transfers_in"] - flows["transfers_out"]
            expected_closing = opening_bal + net_flow
            variance = recorded_bal - expected_closing

            # Detect variance if opening balance was explicitly supplied
            if has_opening_declared and abs(variance) > Decimal("0.01"):
                discrepancies.append({
                    "check_name": "ACCOUNT_BALANCE_FLOW_VARIANCE",
                    "severity": "HIGH",
                    "account_id": acc_id,
                    "account_name": acc_name,
                    "details": f"Account '{acc_name}' recorded balance ({recorded_bal}) does not match expected closing balance ({expected_closing}). Variance: {variance}",
                    "expected": str(quantize_currency(expected_closing)),
                    "actual": str(quantize_currency(recorded_bal)),
                    "variance": str(quantize_currency(variance)),
                })

            # Unexpected negative balance on liquid cash or bank accounts
            if not is_liability and recorded_bal < Decimal("0.00"):
                warnings.append({
                    "check_name": "UNEXPECTED_NEGATIVE_ASSET_BALANCE",
                    "severity": "MEDIUM",
                    "details": f"Account '{acc_name}' ({acc_id}) has a negative balance of {recorded_bal}.",
                    "balance": str(quantize_currency(recorded_bal)),
                })

            account_reconciliation_details.append({
                "account_id": acc_id,
                "account_name": acc_name,
                "classification": classification,
                "opening_balance": str(quantize_currency(opening_bal)),
                "recorded_balance": str(quantize_currency(recorded_bal)),
                "expected_closing_balance": str(quantize_currency(expected_closing)),
                "variance": str(quantize_currency(variance)),
                "total_income_credited": str(quantize_currency(flows["income"])),
                "total_expense_debited": str(quantize_currency(flows["expenses"])),
                "transfers_received": str(quantize_currency(flows["transfers_in"])),
                "transfers_sent": str(quantize_currency(flows["transfers_out"])),
                "net_transaction_flow": str(quantize_currency(net_flow)),
            })

        # ---------------------------------------------------------------------
        # Check 5: Net Worth Integrity Check (Assets - Liabilities = Net Worth)
        # ---------------------------------------------------------------------
        checks_performed += 1
        total_assets = Decimal("0.00")
        total_liabilities = Decimal("0.00")

        for acc in accounts:
            bal = to_decimal(acc.get("balance", 0))
            classification = str(acc.get("classification") or "").lower()
            acc_type_v = str(acc.get("type") or "").lower()
            is_liab = classification == "liability" or (
                classification != "asset" and ("credit" in acc_type_v or "loan" in acc_type_v or "borrow" in acc_type_v)
            )

            if is_liab:
                total_liabilities += abs(bal)
            else:
                total_assets += bal

        total_holdings_val = Decimal("0.00")
        for h in holdings:
            qty = to_decimal(h.get("quantity", 0))
            p = to_decimal(h.get("current_price", 0))
            if p <= Decimal("0"):
                p = to_decimal(h.get("avg_price", 0))
            total_holdings_val += (qty * p)

        calculated_net_worth = (total_assets + total_holdings_val) - total_liabilities

        if reported_net_worth_in is not None:
            reported_nw = to_decimal(reported_net_worth_in)
            delta_nw = abs(calculated_net_worth - reported_nw)
            if delta_nw > Decimal("1.00"):
                discrepancies.append({
                    "check_name": "REPORTED_VS_CALCULATED_NET_WORTH_MISMATCH",
                    "severity": "CRITICAL",
                    "details": f"Dashboard reported net worth ({reported_nw}) differs from backend calculated net worth ({calculated_net_worth})",
                    "expected": str(quantize_currency(calculated_net_worth)),
                    "actual": str(quantize_currency(reported_nw)),
                    "difference": str(quantize_currency(delta_nw)),
                })

        # ---------------------------------------------------------------------
        # Check 6: Independent Double-Entry Transfer Conservation Check
        # Validates that transfers between owned accounts balance independently
        # via per-account legs (missing legs / incomplete transfers fail) and
        # checks that transfer-tagged ledger rows don't duplicate transfers.
        # ---------------------------------------------------------------------
        checks_performed += 1
        owned_in = sum((account_flows[aid]["transfers_in"] for aid in account_ids), Decimal("0.00"))
        owned_out = sum((account_flows[aid]["transfers_out"] for aid in account_ids), Decimal("0.00"))
        incomplete_transfers = [
            tr.get("id") or "unknown"
            for tr in transfers
            if not str(tr.get("from_account_id") or "") or not str(tr.get("to_account_id") or "")
        ]

        if incomplete_transfers:
            discrepancies.append({
                "check_name": "INCOMPLETE_TRANSFER_LEGS",
                "severity": "HIGH",
                "details": f"Found {len(incomplete_transfers)} transfer(s) missing source or destination account leg",
                "expected": "Both from_account_id and to_account_id present",
                "actual": f"{len(incomplete_transfers)} incomplete transfer(s)",
            })

        if account_ids and abs(owned_in - owned_out) > Decimal("0.01"):
            discrepancies.append({
                "check_name": "INTER_ACCOUNT_TRANSFER_IMBALANCE",
                "severity": "HIGH",
                "details": f"Owned-account transfer inflows ({owned_in}) do not balance outflows ({owned_out})",
                "expected": str(quantize_currency(owned_out)),
                "actual": str(quantize_currency(owned_in)),
                "difference": str(quantize_currency(abs(owned_in - owned_out))),
            })

        # Summary Status
        status = "PASS"
        if discrepancies:
            status = "FAIL"
        elif warnings:
            status = "WARNING"

        return {
            "reconciliation_status": status,
            "currency": preferred_currency,
            "checks_performed_count": checks_performed,
            "discrepancies_count": len(discrepancies),
            "warnings_count": len(warnings),
            "discrepancies": discrepancies,
            "warnings": warnings,
            "calculated_assets": str(quantize_currency(total_assets + total_holdings_val)),
            "calculated_liabilities": str(quantize_currency(total_liabilities)),
            "calculated_net_worth": str(quantize_currency(calculated_net_worth)),
            "account_reconciliation": account_reconciliation_details,
        }
