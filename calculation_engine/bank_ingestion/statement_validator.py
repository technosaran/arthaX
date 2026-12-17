"""
Financial Calculation Engine - Statement Validation Engine
Strict mathematical reconciliation and continuity checking for bank statements.
"""

from decimal import Decimal
from typing import List, Optional, Tuple
from .models import ParsedTransactionItem, StatementMetadata, ValidationResult


TOLERANCE = Decimal("0.01")


def validate_statement_math(
    metadata: StatementMetadata,
    transactions: List[ParsedTransactionItem],
) -> ValidationResult:
    """
    Validates:
    Opening Balance + Total Credits - Total Debits == Closing Balance
    """
    total_credits = Decimal("0.00")
    total_debits = Decimal("0.00")
    errors: List[str] = []
    warnings: List[str] = []

    if metadata.statement_period_start > metadata.statement_period_end:
        errors.append("Statement period start date must be on or before its end date.")

    for tx in transactions:
        if tx.direction not in ("CREDIT", "DEBIT"):
            errors.append(f"Transaction row {tx.raw_row_index} has invalid direction '{tx.direction}'.")
            continue
        if not tx.amount.is_finite() or tx.amount <= Decimal("0.00"):
            errors.append(
                f"Transaction row {tx.raw_row_index} has an invalid non-positive or non-finite amount."
            )
            continue

        if tx.direction == "CREDIT":
            total_credits += tx.amount
        elif tx.direction == "DEBIT":
            total_debits += tx.amount

        if metadata.statement_period_start <= metadata.statement_period_end:
            if (
                tx.transaction_date < metadata.statement_period_start
                or tx.transaction_date > metadata.statement_period_end
            ):
                errors.append(
                    f"Transaction on {tx.transaction_date} falls outside declared period "
                    f"({metadata.statement_period_start} to {metadata.statement_period_end})."
                )

    reported_credits = (
        metadata.reported_total_credits
        if metadata.reported_total_credits is not None
        else metadata.total_credits
    )
    reported_debits = (
        metadata.reported_total_debits
        if metadata.reported_total_debits is not None
        else metadata.total_debits
    )

    if reported_credits is not None:
        if reported_credits < Decimal("0.00"):
            errors.append("Reported total credits cannot be negative.")
        elif abs(reported_credits - total_credits) > TOLERANCE:
            errors.append(
                f"Reported total credits ({reported_credits}) differs from "
                f"sum of transactions ({total_credits})."
            )

    if reported_debits is not None:
        if reported_debits < Decimal("0.00"):
            errors.append("Reported total debits cannot be negative.")
        elif abs(reported_debits - total_debits) > TOLERANCE:
            errors.append(
                f"Reported total debits ({reported_debits}) differs from "
                f"sum of transactions ({total_debits})."
            )

    calculated_closing = metadata.opening_balance + total_credits - total_debits
    discrepancy = abs(calculated_closing - metadata.closing_balance)
    if discrepancy > TOLERANCE:
        errors.append(
            f"Mathematical discrepancy: Opening ({metadata.opening_balance}) + "
            f"Credits ({total_credits}) - Debits ({total_debits}) = "
            f"{calculated_closing}, but reported Closing is {metadata.closing_balance}. "
            f"Difference of {discrepancy}."
        )
    is_valid = discrepancy <= TOLERANCE and not errors

    return ValidationResult(
        is_valid=is_valid,
        opening_balance=metadata.opening_balance,
        total_credits=total_credits,
        total_debits=total_debits,
        reported_total_credits=reported_credits,
        reported_total_debits=reported_debits,
        calculated_closing_balance=calculated_closing,
        reported_closing_balance=metadata.closing_balance,
        discrepancy_amount=discrepancy,
        transaction_count=len(transactions),
        errors=errors,
        warnings=warnings,
    )


def validate_statement_continuity(
    prior_closing_balance: Decimal,
    new_opening_balance: Decimal,
) -> Tuple[bool, Optional[str]]:
    """
    Validates continuity between consecutive statements:
    New Opening Balance must equal Prior Closing Balance.
    """
    diff = abs(new_opening_balance - prior_closing_balance)
    if diff <= TOLERANCE:
        return True, None
    return False, (
        f"Statement continuity break: Previous closing balance ({prior_closing_balance}) "
        f"does not match new statement opening balance ({new_opening_balance}). Discrepancy: {diff}."
    )
