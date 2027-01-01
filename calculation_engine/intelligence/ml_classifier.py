"""
Financial Calculation Engine - Lightweight Hybrid ML Transaction Classifier
Implements a pure-Python/NumPy TF-IDF + Multinomial Naive Bayes hybrid text classifier
using word unigrams, word bigrams, and character 3-5-grams tuned for Indian banking
narrations, UPI VPAs, and concatenated merchant strings.

Supports:
1. Seeded Indian financial narration priors across canonical expense categories.
2. Per-request online user-history personalization (`labeled_examples`) without mutating
   shared global state, preserving strict multi-tenant isolation.
3. Strict abstention thresholds (minimum informative token hits, posterior probability,
   and top-2 probability margin) so ambiguous/gibberish narrations fall back cleanly to
   human review (`needs_review=True`).
"""

from __future__ import annotations

import importlib.util
import math
import re
from collections import Counter, defaultdict
from dataclasses import dataclass
from typing import Any, Dict, List, Optional, Sequence, Tuple

_NUMPY_AVAILABLE = importlib.util.find_spec("numpy") is not None


# Strip noisy banking boilerplate, UTR/RRN numbers, IFSC codes, and UPI handles' domain noise
_BOILERPLATE_TOKENS = frozenset({
    "upi", "imps", "neft", "rtgs", "nach", "ach", "ecs", "pos", "ecom", "atm", "inb",
    "dr", "cr", "wdl", "tfr", "dep", "tx", "txn", "trf", "pay", "payment", "paid",
    "to", "from", "by", "via", "for", "the", "and", "of", "in", "on", "at", "ref",
    "note", "order", "transfer", "bank", "india", "ltd", "pvt", "private", "limited",
    "p2m", "p2p", "p2a", "okicici", "okhdfcbank", "okaxis", "oksbi", "ybl", "ibl",
    "axl", "ptybl", "paytm", "icici", "hdfc", "hdfcbank", "axis", "axisbank", "sbi",
    "kotak", "indus", "yesbank", "federal", "apl", "rapl", "barodampay", "paytmqr",
    "bharatpe", "phonepe", "gpay", "misc", "other", "remarks", "na",
    "debit", "credit", "withdrawal", "deposit", "unknown", "merchant",
})

_GENERIC_PLACEHOLDER_RE = re.compile(
    r"^(?:bank\s+(?:debit|credit)|unknown(?:\s+merchant)?|other\s+(?:expense|inflow|income)|card\s+purchase|upi\s+payment|cash\s+withdrawal|atm\s+withdrawal)$",
    re.IGNORECASE,
)

_IFSC_RE = re.compile(r"\b[a-z]{4}0[a-z0-9]{6}\b")
_VPA_SUFFIX_RE = re.compile(r"@([a-z0-9.-]{2,32})\b")
_LONG_NUM_RE = re.compile(r"\b\d{4,}\b")
_NON_ALNUM_RE = re.compile(r"[^a-z0-9\s]+")

# Mapping from canonical categories to Financial Transaction Types
CATEGORY_TO_TX_TYPE: Dict[str, str] = {
    "Food & Dining": "FOOD_DINING",
    "Groceries": "FOOD_DINING",
    "Transportation": "TRAVEL",
    "Travel": "TRAVEL",
    "Utilities": "UTILITIES",
    "Healthcare & Fitness": "MERCHANT_EXPENSE",
    "Shopping": "SHOPPING",
    "Beauty & Skincare": "SHOPPING",
    "Entertainment": "MERCHANT_EXPENSE",
    "Education": "MERCHANT_EXPENSE",
    "Rent & Housing": "RENT",
    "Home & Maintenance": "MERCHANT_EXPENSE",
    "Personal Care & Grooming": "MERCHANT_EXPENSE",
    "Vehicle & Servicing": "MERCHANT_EXPENSE",
    "Fitness & Sports": "MERCHANT_EXPENSE",
    "Pet Care & Vet": "MERCHANT_EXPENSE",
    "Charity & Community": "MERCHANT_EXPENSE",
    "Office & Coworking": "MERCHANT_EXPENSE",
    "Alcohol & Nightlife": "MERCHANT_EXPENSE",
    "Insurance": "INSURANCE",
    "Investments": "INVESTMENT_PURCHASE",
    "Loans & EMIs": "LOAN_EMI",
}

# Curated Indian banking & UPI training priors (category, narration examples)
_SEED_CORPUS: List[Tuple[str, str]] = [
    # Food & Dining
    ("Food & Dining", "chayos chai sutta bar darshini tiffin centre idli dosa meals"),
    ("Food & Dining", "annapurna mess udipi sagar bhavan pure veg thali restaurant"),
    ("Food & Dining", "saravana bhavan a2b adyar ananda bhavan filter coffee snacks"),
    ("Food & Dining", "biryani blues paradise megastar shawarma momo corner kitchen"),
    ("Food & Dining", "cloud kitchen tiffin service homemade lunch dinner dabba"),
    ("Food & Dining", "bakery pastry cake shop confectioners sweets mithai corner bakes"),
    ("Food & Dining", "roastery espresso cold brew bistro cafe lounge burger fries"),
    ("Food & Dining", "canteen mess food court dhaba tandoor kebab grill snacks juice"),
    # Groceries
    ("Groceries", "kirana ration store kiranawala provision general mart"),
    ("Groceries", "fresh vegetables fruits sabzi mandi organic farm dairy milk"),
    ("Groceries", "heritage milk booth nandini parlour paneer curd butter eggs"),
    ("Groceries", "meat shop poultry seafood mutton chicken fish market broilers"),
    ("Groceries", "supermarket hypermarket minimart departmental provisions staples bazaar"),
    ("Groceries", "instamart zepto blinkit grofers bbdaily bigbasket dmart nilgiris"),
    # Transportation
    ("Transportation", "indian oil hpcl bpcl bharat petroleum fuel station petrol pump bunk"),
    ("Transportation", "cng station ev charging ather grid tata power ez charge"),
    ("Transportation", "namma metro dmrc delhi metro mmrc chennai metro smart card"),
    ("Transportation", "uber ola rapido auto rickshaw cab ride shuttle commute"),
    ("Transportation", "fastag nhai toll plaza expressway highway parking valet"),
    # Travel
    ("Travel", "irctc railway ticket tatkal konkan rail vande bharat"),
    ("Travel", "indigo air india vistara akasa spicejet flight boarding"),
    ("Travel", "makemytrip goibibo yatra cleartrip easemytrip redbus abhibus"),
    ("Travel", "oyo treebo fabhotels zostel resort homestay lodge booking"),
    # Utilities
    ("Utilities", "bescom mescom tangedco mahadiscom tata power adani electricity bill eb"),
    ("Utilities", "airtel jio vodafone vi bsnl act fibernet hathway broadband fiber"),
    ("Utilities", "indane bharatgas hp gas piped gas mahanagar igl cylinder"),
    ("Utilities", "tata play dish tv d2h airtel digital cable recharge"),
    ("Utilities", "municipal water board bwssb jal board utility bill payment"),
    # Healthcare & Fitness
    ("Healthcare & Fitness", "apollo medplus wellness forever dawaai pharmeasy 1mg pharmacy"),
    ("Healthcare & Fitness", "diagnostic pathology blood test scan mri xray thyrocare lalpath"),
    ("Healthcare & Fitness", "dental clinic ortho eye hospital nursing home consultation polyclinic"),
    ("Healthcare & Fitness", "sri sakthi amma health hospital healthcare narayani cmc vellore"),
    ("Healthcare & Fitness", "medicos surgicals chemist druggist physiotheraphy ayurveda homeo"),
    ("Healthcare & Fitness", "cult fit gold gym anytime fitness yoga pilates crossfit"),
    ("Healthcare & Fitness", "lenskart titan eyeplus specs spectacles opticals contact lens"),
    # Shopping
    ("Shopping", "amazon flipkart myntra ajio meesho tatacliq nykaa fashion"),
    ("Shopping", "decathlon sport equipment shoes apparel garments boutique tailors"),
    ("Shopping", "croma reliance digital vijay sales apple store electronics gadgets"),
    ("Shopping", "ikea pepperfry home centre urban ladder furniture decor"),
    ("Shopping", "bluedart delhivery dtdc courier parcel shipping post"),
    # Beauty & Skincare
    ("Beauty & Skincare", "nykaa mamaearth minimalist plum sugar cosmetics skincare serum"),
    ("Beauty & Skincare", "sephora mac tira bath body works perfume fragrance makeup"),
    # Personal Care & Grooming
    ("Personal Care & Grooming", "naturals green trends jawed habib Toni guy salon haircut"),
    ("Personal Care & Grooming", "barber shop grooming parlor parlour waxing spa massage"),
    # Home & Maintenance
    ("Home & Maintenance", "urban company urbanclap plumber electrician carpenter ac repair"),
    ("Home & Maintenance", "pest control deep cleaning maid housekeeping laundry dryclean"),
    ("Home & Maintenance", "asian paints hardware sanitary plumbing tiles electricals"),
    # Entertainment
    ("Entertainment", "pvr inox cinepolis bookmyshow movie ticket multiplex imax"),
    ("Entertainment", "netflix prime video hotstar spotify apple music youtube premium"),
    ("Entertainment", "steam playstation xbox nintendo gaming arcade bowling amusement"),
    # Education
    ("Education", "udemy coursera upgrad scalar byjus unacademy allen coaching"),
    ("Education", "school college university semester tuition exam registration fee"),
    ("Education", "crossword sapna book house stationery xerox printout binding"),
    # Rent & Housing
    ("Rent & Housing", "nobroker cred rent house rent flat lease monthly maintenance"),
    ("Rent & Housing", "mygate nobrokerhood apartment society maintenance corpus fund"),
    ("Rent & Housing", "pg hostel accommodation landlord security deposit"),
    # Vehicle & Servicing
    ("Vehicle & Servicing", "maruti hyundai honda tata motors royal enfield service center"),
    ("Vehicle & Servicing", "car wash detailing wheel alignment tyre puncture spares garage"),
    # Pet Care & Vet
    ("Pet Care & Vet", "heads up for tails supertails pet clinic vet veterinary dog cat food"),
    # Charity & Community
    ("Charity & Community", "ketto milaap giveindia donation charity ngo temple trust"),
    # Office & Coworking
    ("Office & Coworking", "wework awfis innov8 coworking desk workspace meeting room"),
    # Alcohol & Nightlife
    ("Alcohol & Nightlife", "madhuloka drops wine shop liquor spirits brewery microbrewery pub"),
    # Subscriptions & Software / Office tech
    ("Utilities", "google cloud aws vercel github openai chatgpt subscription saas"),
    # Insurance
    ("Insurance", "lic of india life insurance policy premium renewal term plan"),
    ("Insurance", "hdfc ergo icici lombard star health niva bupa acko insurance premium"),
    # Loans & EMIs
    ("Loans & EMIs", "bajaj finance hdb financial home loan car loan personal loan emi nach"),
    ("Loans & EMIs", "emi loan repayment principal interest installment auto debit mandate"),
    # Investments
    ("Investments", "zerodha broking groww upstox angel one kuvera coin sip mutual fund"),
    ("Investments", "iccl nse clearing ppfas nippon mirae asset systematic investment sip"),
]


@dataclass(frozen=True)
class MLPrediction:
    category: str
    transaction_type: str
    confidence: float
    margin: float
    matched_features: int
    method: str
    top_scores: Tuple[Tuple[str, float], ...]
    margin_top2: float = 0.0
    entropy: float = 0.0
    needs_user_confirmation: bool = False


def normalize_merchant_text(raw: str) -> str:
    """
    Normalize Indian banking narration / merchant string by stripping UPI/IMPS/NEFT/RTGS
    boilerplate, VPA @bank suffixes, IFSC codes, and long numeric references.
    """
    text = str(raw or "").lower()
    text = _IFSC_RE.sub(" ", text)
    text = _VPA_SUFFIX_RE.sub(" ", text)
    text = _LONG_NUM_RE.sub(" ", text)
    text = _NON_ALNUM_RE.sub(" ", text)
    tokens = [t for t in text.split() if len(t) >= 2 and t not in _BOILERPLATE_TOKENS]
    return " ".join(tokens)


def _clean_text_for_ml(raw: str) -> str:
    """Normalize banking narration and extract clean words + VPA local parts."""
    return normalize_merchant_text(raw)


def extract_ml_features(
    raw: str,
    amount: Optional[float] = None,
    tx_date: Optional[str] = None,
) -> List[str]:
    """
    Extract word unigrams, word bigrams, character 3-5-grams, coarse amount bucket,
    calendar window (early-month rent/EMI vs late-month), and payment rail cues.
    Char 3-5-grams handle concatenated Indian merchant names (e.g. 'RAJUCHAI', 'APOLLOPHARM').
    """
    cleaned = _clean_text_for_ml(raw)
    if not cleaned:
        return []

    words = cleaned.split()
    feats: List[str] = []

    for w in words:
        # Skip short alphanumeric random codes like 'xyz9182' unless user-learned
        if any(c.isdigit() for c in w) and any(c.isalpha() for c in w) and len(w) <= 8:
            feats.append(f"w:{w}")
            continue
        feats.append(f"w:{w}")
        if len(w) >= 4:
            padded = f"<{w}>"
            for n in (3, 4, 5):
                if len(padded) >= n:
                    for i in range(len(padded) - n + 1):
                        feats.append(f"c{n}:{padded[i : i + n]}")

    for i in range(len(words) - 1):
        feats.append(f"b:{words[i]}_{words[i + 1]}")

    # Coarse log-amount bucket (weak prior, never dominates text evidence)
    if amount is not None and amount > 0:
        if amount < 150:
            feats.append("amt:micro")
        elif amount < 1000:
            feats.append("amt:small")
        elif amount < 5000:
            feats.append("amt:medium")
        elif amount < 25000:
            feats.append("amt:large")
        else:
            feats.append("amt:xlarge")
        if amount >= 1000 and int(round(amount)) % 500 == 0:
            feats.append("amt:round_500")

    # Calendar cycle features (ISO date YYYY-MM-DD)
    if tx_date and len(tx_date) >= 10:
        try:
            day_num = int(tx_date[8:10])
            if 1 <= day_num <= 10:
                feats.append("cal:early_month_1_10")
            elif 11 <= day_num <= 20:
                feats.append("cal:mid_month_11_20")
            elif day_num >= 21:
                feats.append("cal:late_month_21_31")
        except ValueError:
            pass

    raw_lower = str(raw or "").lower()
    if any(k in raw_lower for k in ("pos ", "pos/", "swipe", "card purchase")):
        feats.append("ch:pos")
    elif any(k in raw_lower for k in ("neft", "imps", "rtgs", "nach", "ecs")):
        feats.append("ch:bank_rail")
    elif any(k in raw_lower for k in ("atw", "atm wdl", "atm withdrawal")):
        feats.append("ch:atm")
    elif "upi" in raw_lower or "@" in raw_lower:
        feats.append("ch:upi")

    return feats


class TransactionMLClassifier:
    """
    Multinomial Naive Bayes + TF-IDF weighted hybrid classifier for Indian bank narrations.
    Pre-trained on seeded Indian priors and optionally adapted per-request from user history.
    """

    def __init__(self, alpha: float = 0.5) -> None:
        self.alpha = alpha
        self.class_token_counts: Dict[str, Counter] = defaultdict(Counter)
        self.class_total_tokens: Dict[str, float] = defaultdict(float)
        self.class_doc_counts: Dict[str, float] = defaultdict(float)
        self.vocab: set[str] = set()
        self.doc_freq: Counter = Counter()
        self.total_docs: float = 0.0
        self._fit_seed_corpus()

    def _fit_seed_corpus(self) -> None:
        for category, text in _SEED_CORPUS:
            self._add_document(category, text, weight=1.0)

    def _add_document(
        self,
        category: str,
        text: str,
        weight: float = 1.0,
        amount: Optional[float] = None,
    ) -> None:
        feats = extract_ml_features(text, amount=amount)
        if not feats:
            return
        self.total_docs += weight
        self.class_doc_counts[category] += weight
        seen_in_doc = set()
        counts = Counter(feats)
        for feat, tf in counts.items():
            # Sublinear TF scaling
            tf_weight = (1.0 + math.log(tf)) * weight
            self.class_token_counts[category][feat] += tf_weight
            self.class_total_tokens[category] += tf_weight
            self.vocab.add(feat)
            if feat not in seen_in_doc:
                self.doc_freq[feat] += 1
                seen_in_doc.add(feat)

    def _compute_idf(self, feat: str, extra_doc_freq: Counter, extra_total_docs: float) -> float:
        df = self.doc_freq.get(feat, 0) + extra_doc_freq.get(feat, 0)
        n_docs = self.total_docs + extra_total_docs
        return math.log((1.0 + n_docs) / (1.0 + df)) + 1.0

    def predict(
        self,
        narration: str,
        amount: Optional[float] = None,
        labeled_examples: Optional[Sequence[Dict[str, Any]]] = None,
        min_confidence: float = 0.72,
        min_margin: float = 0.18,
        min_matched_features: int = 3,
        tx_date: Optional[str] = None,
    ) -> Optional[MLPrediction]:
        """
        Predict category for an unseen transaction narration.
        Returns None when evidence is too weak or ambiguous (abstains safely).
        """
        if not narration or _GENERIC_PLACEHOLDER_RE.match(" ".join(str(narration).split())):
            return None
        feats = extract_ml_features(narration, amount=amount, tx_date=tx_date)
        text_feats = [f for f in feats if not f.startswith(("amt:", "cal:", "ch:"))]
        if len(text_feats) < 2:
            return None

        # Optional per-request personalization from user's labeled transaction history
        user_token_counts: Dict[str, Counter] = defaultdict(Counter)
        user_total_tokens: Dict[str, float] = defaultdict(float)
        user_doc_counts: Dict[str, float] = defaultdict(float)
        user_doc_freq: Counter = Counter()
        user_vocab: set[str] = set()
        user_total_docs = 0.0

        if labeled_examples:
            for ex in labeled_examples:
                cat = str(ex.get("category") or "").strip()
                ex_text = str(ex.get("original_narration") or ex.get("narration") or ex.get("title") or "").strip()
                if not cat or not ex_text or cat in ("Other Expense", "Other Inflow", "Unknown", "Uncategorized"):
                    continue
                ex_amt = ex.get("amount")
                try:
                    ex_amt_f = float(ex_amt) if ex_amt is not None else None
                except (TypeError, ValueError):
                    ex_amt_f = None
                ex_date = ex.get("date") or ex.get("expense_date") or ex.get("transaction_date")
                ex_date_str = str(ex_date).strip() if ex_date else None
                ex_feats = extract_ml_features(ex_text, amount=ex_amt_f, tx_date=ex_date_str)
                if not ex_feats:
                    continue
                # User corrections carry strong signal (3x seed weight)
                w = 3.0
                user_total_docs += w
                user_doc_counts[cat] += w
                seen_ex = set()
                for feat, tf in Counter(ex_feats).items():
                    tf_w = (1.0 + math.log(tf)) * w
                    user_token_counts[cat][feat] += tf_w
                    user_total_tokens[cat] += tf_w
                    user_vocab.add(feat)
                    if feat not in seen_ex:
                        user_doc_freq[feat] += 1
                        seen_ex.add(feat)

        categories = set(self.class_doc_counts.keys()) | set(user_doc_counts.keys())
        if not categories:
            return None

        vocab_size = max(1, len(self.vocab | user_vocab))
        total_docs_all = self.total_docs + user_total_docs
        feat_counts = Counter(feats)

        # Count how many query text features exist anywhere in training vocab
        known_text_feats = sum(1 for f in text_feats if f in self.vocab or f in user_vocab)
        if known_text_feats < min_matched_features:
            return None

        log_scores: Dict[str, float] = {}
        cosine_scores: Dict[str, float] = {}
        matched_by_cat: Dict[str, int] = {}
        word_hits_by_cat: Dict[str, int] = {}

        # Precompute query TF-IDF vector norm for Cosine Prototype scoring
        q_tfidf: Dict[str, float] = {}
        q_norm_sq = 0.0
        for feat, q_tf in feat_counts.items():
            if feat not in self.vocab and feat not in user_vocab:
                continue
            idf = min(self._compute_idf(feat, user_doc_freq, user_total_docs), 3.5)
            kind_boost = 1.6 if feat.startswith("w:") else (2.0 if feat.startswith("b:") else (0.45 if feat.startswith("amt:") else 0.75))
            w_q = (1.0 + math.log(q_tf)) * idf * kind_boost
            q_tfidf[feat] = w_q
            q_norm_sq += w_q * w_q
        q_norm = math.sqrt(q_norm_sq) if q_norm_sq > 0 else 1.0

        # Total corpus token counts across all categories for Complement NB adjustment
        global_feat_totals: Dict[str, float] = {}
        global_all_tokens = sum(self.class_total_tokens.values()) + sum(user_total_tokens.values())
        for feat in q_tfidf:
            global_feat_totals[feat] = sum(
                self.class_token_counts.get(c, {}).get(feat, 0.0) + user_token_counts.get(c, {}).get(feat, 0.0)
                for c in categories
            )

        for cat in categories:
            prior = (self.class_doc_counts.get(cat, 0.0) + user_doc_counts.get(cat, 0.0) + 0.5) / (
                total_docs_all + 0.5 * len(categories)
            )
            log_prob = math.log(prior)
            comp_log_penalty = 0.0
            cat_total_tok = self.class_total_tokens.get(cat, 0.0) + user_total_tokens.get(cat, 0.0)
            denom = cat_total_tok + self.alpha * vocab_size
            comp_denom = max(1.0, (global_all_tokens - cat_total_tok) + self.alpha * vocab_size)

            cat_hits = 0
            word_hits = 0
            dot_prod = 0.0
            proto_norm_sq = 0.0

            # Prototype L2 norm over category's tokens
            cat_seed_map = self.class_token_counts.get(cat, {})
            cat_user_map = user_token_counts.get(cat, {})
            for p_feat in set(cat_seed_map.keys()) | set(cat_user_map.keys()):
                p_tok = cat_seed_map.get(p_feat, 0.0) + cat_user_map.get(p_feat, 0.0)
                if p_tok <= 0:
                    continue
                p_idf = min(self._compute_idf(p_feat, user_doc_freq, user_total_docs), 3.5)
                p_boost = 1.6 if p_feat.startswith("w:") else (2.0 if p_feat.startswith("b:") else (0.45 if p_feat.startswith("amt:") else 0.75))
                p_w = p_tok * p_idf * p_boost
                proto_norm_sq += p_w * p_w
                if p_feat in q_tfidf:
                    dot_prod += q_tfidf[p_feat] * p_w

            proto_norm = math.sqrt(proto_norm_sq) if proto_norm_sq > 0 else 1.0
            cosine_scores[cat] = dot_prod / (q_norm * proto_norm)

            for feat, q_tf in feat_counts.items():
                if feat not in self.vocab and feat not in user_vocab:
                    continue
                idf = self._compute_idf(feat, user_doc_freq, user_total_docs)
                kind_boost = 1.6 if feat.startswith("w:") else (2.0 if feat.startswith("b:") else (0.45 if feat.startswith("amt:") else 0.75))
                tok_count = cat_seed_map.get(feat, 0.0) + cat_user_map.get(feat, 0.0)
                if tok_count > 0 and not feat.startswith(("amt:", "cal:", "ch:")):
                    cat_hits += 1
                    if feat.startswith("w:") or feat.startswith("b:"):
                        word_hits += 1
                prob_f = (tok_count + self.alpha) / denom
                comp_count = max(0.0, global_feat_totals.get(feat, 0.0) - tok_count)
                comp_prob_f = (comp_count + self.alpha) / comp_denom
                weight_f = q_tf * kind_boost * min(idf, 3.5)
                log_prob += weight_f * math.log(prob_f)
                comp_log_penalty += weight_f * math.log(comp_prob_f)

            # Hybrid Multinomial + Complement NB + Cosine Prototype score
            hybrid_nb = 0.75 * log_prob - 0.25 * comp_log_penalty
            log_scores[cat] = hybrid_nb + 4.5 * cosine_scores[cat]
            matched_by_cat[cat] = cat_hits
            word_hits_by_cat[cat] = word_hits

        # Temperature-scaled softmax for calibrated confidence
        max_log = max(log_scores.values())
        exp_scores = {c: math.exp(max(-50.0, (s - max_log) * 0.65)) for c, s in log_scores.items()}
        sum_exp = sum(exp_scores.values()) or 1.0
        probs = sorted(((c, v / sum_exp) for c, v in exp_scores.items()), key=lambda x: x[1], reverse=True)

        best_cat, best_prob = probs[0]
        second_prob = probs[1][1] if len(probs) > 1 else 0.0
        margin = best_prob - second_prob
        raw_entropy = -sum(p * math.log(p) for _, p in probs if p > 1e-12)
        norm_entropy = raw_entropy / math.log(len(probs)) if len(probs) > 1 else 0.0

        best_word_hits = word_hits_by_cat.get(best_cat, 0)
        best_total_hits = matched_by_cat.get(best_cat, 0)
        best_cosine = cosine_scores.get(best_cat, 0.0)
        has_long_concat_token = any(f.startswith("w:") and len(f) >= 10 for f in text_feats)
        # Prevent accidental char n-gram collisions on unknown/personal names (e.g. 'ANKIT VERMA'):
        # require >=1 exact word/bigram match, OR a long concatenated merchant token (>=8 chars)
        # with strong subword overlap (>=7 char n-gram hits and meaningful cosine similarity).
        if best_total_hits < min_matched_features:
            return None
        if best_word_hits == 0 and (not has_long_concat_token or best_total_hits < 7 or best_cosine < 0.12):
            return None
        if best_prob < min_confidence or margin < min_margin:
            return None

        used_user = user_doc_counts.get(best_cat, 0.0) > 0
        method = "NB_TFIDF_USER_ADAPTED" if used_user else "NB_TFIDF_INDIAN_PRIOR"
        tx_type = CATEGORY_TO_TX_TYPE.get(best_cat, "MERCHANT_EXPENSE")
        # Cap ML confidence at 0.91 unless heavily user-adapted, keeping deterministic rules higher.
        # Subword-only matches (without exact word hits) stay capped below auto-confirm threshold.
        max_cap = 0.76 if best_word_hits == 0 else (0.94 if used_user else 0.91)
        calibrated_conf = round(min(max_cap, max(0.72, best_prob)), 4)
        needs_confirmation = bool(best_word_hits == 0 or calibrated_conf < 0.78 or margin < 0.22 or norm_entropy > 0.65)

        return MLPrediction(
            category=best_cat,
            transaction_type=tx_type,
            confidence=calibrated_conf,
            margin=round(margin, 4),
            matched_features=matched_by_cat.get(best_cat, 0),
            method=method,
            top_scores=tuple((c, round(p, 4)) for c, p in probs[:3]),
            margin_top2=round(margin, 4),
            entropy=round(norm_entropy, 4),
            needs_user_confirmation=needs_confirmation,
        )


ml_classifier = TransactionMLClassifier()
