"""
Financial Calculation Engine - Custom Domain Exceptions
"""

class CalculationEngineException(Exception):
    """Base exception for all financial calculation engine errors."""
    def __init__(self, message: str, code: str = "CALCULATION_ERROR", details: dict = None):
        super().__init__(message)
        self.message = message
        self.code = code
        self.details = details or {}


class InvalidFinancialDataError(CalculationEngineException):
    """Raised when monetary inputs contain invalid formats, NaN, Infinity, or impossible states."""
    def __init__(self, message: str, details: dict = None):
        super().__init__(message, code="INVALID_FINANCIAL_DATA", details=details)


class OutOfRangeFinancialValueError(CalculationEngineException):
    """Raised when input amounts exceed permissible realistic bounds (e.g., negative quantity, extreme values)."""
    def __init__(self, message: str, details: dict = None):
        super().__init__(message, code="OUT_OF_RANGE_VALUE", details=details)
