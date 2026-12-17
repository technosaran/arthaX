/**
 * Smart Expense & Indian SMS Parser Utility
 * Parses casual messages (e.g., "Dinner 650 HDFC", "Spent 1,25,000 for flight on ICICI")
 * as well as structured Indian bank debit/card/UPI SMS alerts into structured transactions.
 */

export interface AccountSummary {
  id: string;
  name: string;
  type: string;
  balance: number;
  last_four?: string | null;
}

export interface ParsedExpense {
  amount: number;
  title: string;
  category: string;
  accountQuery?: string;
  rawText: string;
  reference?: string;
  parsedDate?: string;
  channel?: "UPI" | "CARD" | "NETBANKING" | "ATM" | "CASH" | "OTHER";
}

export function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Supports both Western (100,000.00) and Indian (1,25,000.50) grouping plus plain numbers. */
export const INDIAN_NUMBER_PATTERN = "(?:[0-9]{1,3}(?:,[0-9]{2,3})+|[0-9]+)(?:\\.[0-9]{1,2})?";

const MULTIPLIER_RE = new RegExp(
  `(?:₹|rs\\.?|inr)?\\s*(${INDIAN_NUMBER_PATTERN})\\s*(k|thousand|lac|lacs|lakh|lakhs|cr|crore|crores|l)(?=\\b|\\s|$)`,
  "i"
);
const EXPLICIT_PREFIX_RE = new RegExp(`(?:₹|rs\\.?|inr)\\s*(${INDIAN_NUMBER_PATTERN})`, "i");
const EXPLICIT_SUFFIX_RE = new RegExp(`(${INDIAN_NUMBER_PATTERN})\\s*(?:₹|rs\\.?|inr|rupees|/-)`, "i");
const AMT_STRIP_RE = new RegExp(
  `(?:₹|rs\\.?|inr)?\\s*${INDIAN_NUMBER_PATTERN}\\s*(?:₹|rs\\.?|inr|rupees|/-|k|thousand|lac|lacs|lakh|lakhs|cr|crore|crores|l)?\\b`,
  "gi"
);
const SMS_VERB_AMT_RE = new RegExp(
  `(?:debited(?:\\s+(?:by|with|for|of))?|spent|paid|sent|withdrawn|charged|purchase\\s+of|txn\\s+of)\\s*(?:rs\\.?|inr|₹)?\\s*(${INDIAN_NUMBER_PATTERN})`,
  "i"
);
const SMS_PREFIX_VERB_AMT_RE = new RegExp(
  `(?:rs\\.?|inr|₹)\\s*(${INDIAN_NUMBER_PATTERN})\\s+(?:has\\s+been\\s+|was\\s+)?(?:debited|spent|paid|sent|withdrawn|charged)`,
  "i"
);

export function parseFormattedNumber(raw?: string | null): number {
  if (!raw) return 0;
  const normalized = raw.replace(/,/g, "").trim();
  if (!normalized || !/^\d+(?:\.\d+)?$/.test(normalized)) return 0;
  const num = Number(normalized);
  return Number.isFinite(num) && num > 0 ? Number(num.toFixed(2)) : 0;
}

export function applyIndianMultiplier(base: number, unitRaw?: string | null): number {
  if (!Number.isFinite(base) || base <= 0) return 0;
  const unit = (unitRaw || "").trim().toLowerCase();
  if (!unit) return Number(base.toFixed(2));
  if (unit === "k" || unit.startsWith("thousand")) return Number((base * 1000).toFixed(2));
  if (unit === "l" || unit === "lac" || unit === "lacs" || unit === "lakh" || unit === "lakhs") {
    return Number((base * 100000).toFixed(2));
  }
  if (unit === "cr" || unit === "crore" || unit === "crores") {
    return Number((base * 10000000).toFixed(2));
  }
  return Number(base.toFixed(2));
}

export function extractAmountFromText(text: string): { amount: number; matchedToken?: string } {
  const clean = (text || "").trim();
  if (!clean) return { amount: 0 };

  // 1. Shorthand multipliers: 2.5k, 1.5 lakh, 2L, 1.2 cr
  const multMatch = clean.match(MULTIPLIER_RE);
  if (multMatch) {
    const val = applyIndianMultiplier(parseFormattedNumber(multMatch[1]), multMatch[2]);
    if (val > 0) return { amount: val, matchedToken: multMatch[0] };
  }

  // 2. Explicit currency prefix or suffix: ₹1,25,000, Rs. 420.00, INR 1,250.00, 500/-, 500 rs
  const prefMatch = clean.match(EXPLICIT_PREFIX_RE);
  if (prefMatch) {
    const val = parseFormattedNumber(prefMatch[1]);
    if (val > 0) return { amount: val, matchedToken: prefMatch[0] };
  }

  const sufMatch = clean.match(EXPLICIT_SUFFIX_RE);
  if (sufMatch) {
    const val = parseFormattedNumber(sufMatch[1]);
    if (val > 0) return { amount: val, matchedToken: sufMatch[0] };
  }

  // 3. Standalone numeric token (ignore card endings after XX/**, dates, and reference numbers)
  const sanitizedForNumeric = clean
    .replace(/\b(?:ending|xx+|x{1,4}|\*{2,}|a\/c\s*no\.?|acct?|card)\s*[xX*]?\d{4,}\b/gi, " ")
    .replace(/\b\d{1,2}[-/.\s]?(?:[a-zA-Z]{3,9}|\d{1,2})[-/.\s]?\d{2,4}\b/g, " ")
    .replace(/\b(?:ref(?:\s*no)?|refno|utr|rrn)[:\s#-]*[A-Za-z0-9]{6,}\b/gi, " ");

  const allNumbersRe = new RegExp(`\\b(${INDIAN_NUMBER_PATTERN})\\b`, "g");
  let candidate: { amount: number; matchedToken?: string } = { amount: 0 };
  let m: RegExpExecArray | null;
  while ((m = allNumbersRe.exec(sanitizedForNumeric)) !== null) {
    const val = parseFormattedNumber(m[1]);
    if (val > 0) {
      candidate = { amount: val, matchedToken: m[0] };
      break;
    }
  }
  return candidate;
}

const KNOWN_VPA_MERCHANTS: Record<string, string> = {
  swiggy: "Swiggy",
  zomato: "Zomato",
  eatsure: "EatSure",
  eatclub: "EatClub",
  blinkit: "Blinkit",
  grofers: "Blinkit",
  zepto: "Zepto",
  instamart: "Swiggy Instamart",
  bigbasket: "BigBasket",
  bbdaily: "BigBasket",
  countrydelight: "Country Delight",
  licious: "Licious",
  amazon: "Amazon",
  amazonpay: "Amazon",
  flipkart: "Flipkart",
  myntra: "Myntra",
  ajio: "Ajio",
  nykaa: "Nykaa",
  dmart: "DMart",
  uber: "Uber",
  olacabs: "Ola",
  rapido: "Rapido",
  blusmart: "BluSmart",
  nammayatri: "Namma Yatri",
  irctc: "IRCTC",
  indigo: "IndiGo",
  redbus: "RedBus",
  fastag: "NETC FASTag",
  airtel: "Airtel",
  jio: "Reliance Jio",
  netflix: "Netflix",
  spotify: "Spotify",
  hotstar: "Disney+ Hotstar",
  bookmyshow: "BookMyShow",
  bms: "BookMyShow",
  cred: "CRED",
  zerodha: "Zerodha",
  groww: "Groww",
  upstox: "Upstox",
  apollo: "Apollo Pharmacy",
  pharmeasy: "PharmEasy",
  "1mg": "Tata 1mg",
  nobroker: "NoBroker",
  urbancompany: "Urban Company",
  urbanclap: "Urban Company",
  croma: "Croma",
  decathlon: "Decathlon",
  lenskart: "Lenskart",
};

const STOP_WORDS = new Set([
  "spent", "spend", "paid", "pay", "for", "on", "at", "via", "using", "with", "from", "to",
  "the", "a", "an", "my", "rs", "inr", "rupees", "rs.", "debited", "credited", "your",
  "account", "a/c", "ac", "acct", "bank", "card", "credit", "debit", "upi", "ending", "dear",
  "customer", "user", "alert", "sms", "txn", "transaction", "bal", "avl", "available",
  "balance", "transferred", "sent", "withdrawn", "purchase", "purchased", "bought", "buy",
  "order", "ordered", "payment", "info", "vpa", "ref", "refno", "utr", "rrn", "not", "you",
  "call", "report", "block", "click", "here", "trf", "date", "if",
]);

const ACCOUNT_STOP_WORDS = new Set([
  "bank", "account", "savings", "current", "credit", "debit", "card", "in", "hand", "a/c", "ac",
  "wallet", "the", "my", "primary", "salary", "cash",
]);

const KNOWN_BANK_NAMES = [
  "hdfc", "sbi", "icici", "axis", "kotak", "indian bank", "idib", "idfc", "indusind",
  "yes bank", "pnb", "bob", "baroda", "canara", "union", "federal", "rbl", "amex",
  "citibank", "citi", "hsbc", "sc", "standard chartered", "gpay", "phonepe", "paytm", "cash",
];

// Ordered by specificity — covers all 31 MASTER_EXPENSE_CATEGORIES cleanly
const RAW_CATEGORY_RULES: Array<{ category: string; keywords: string[] }> = [
  {
    category: "Investments & Wealth",
    keywords: [
      "zerodha", "groww", "upstox", "angel one", "kite", "coin", "kuvera",
      "indmoney", "dhan", "fyers", "smallcase", "sip", "mutual fund", "nps", "ppf",
      "epfo", "sgb", "gold", "safegold", "mmtc-pamp", "wint wealth", "indiabonds",
    ],
  },
  {
    category: "Insurance & Protection",
    keywords: [
      "insurance", "insurance premium", "policybazaar", "lic", "hdfc life", "sbi life",
      "icici prudential", "icici lombard", "hdfc ergo", "star health", "niva bupa",
      "acko", "digit insurance", "tata aia", "max life", "term plan",
    ],
  },
  {
    category: "Debt & Loan EMI",
    keywords: [
      "emi", "loan repayment", "home loan", "car loan", "auto loan", "personal loan",
      "bajaj finserv", "bajaj finance", "hdb financial", "lic housing", "credit card bill", "cc bill",
    ],
  },
  {
    category: "Taxes & Professional Fees",
    keywords: [
      "income tax", "advance tax", "challan 280", "cbdt", "tin nsdl", "gst", "tds",
      "ca fee", "chartered accountant", "legal fee", "notary", "stamp duty",
      "bank charges", "sms charges", "annual fee", "late fee", "forex markup",
    ],
  },
  {
    category: "Pet Care & Vet",
    keywords: [
      "supertails", "heads up for tails", "huft", "pet care", "pet shop",
      "pet food", "vet", "veterinary", "dog food", "cat food",
    ],
  },
  {
    category: "Food & Dining",
    keywords: [
      "swiggy", "zomato", "eatsure", "eatclub", "box8", "magicpin", "eazydiner",
      "dinner", "lunch", "breakfast", "brunch", "supper", "coffee", "tea", "chai",
      "cafe", "starbucks", "chaayos", "chai point", "third wave", "blue tokai",
      "cafe coffee day", "theobroma", "restaurant", "dhaba", "hotel", "food",
      "pizza", "burger", "mcdonalds", "mcdonald", "kfc", "dominos", "subway",
      "taco bell", "biryani", "dosa", "idli", "tiffin", "canteen", "bakery", "bakes", "snacks",
      "drinks", "dining", "eats", "haldiram", "bikanervala", "barbeque nation",
      "mess", "bhavan", "darshini", "udupi", "sweets", "juices", "fast food",
    ],
  },
  {
    category: "Alcohol & Nightlife",
    keywords: [
      "liquor", "wine shop", "wines", "whisky", "beer", "brewery", "microbrewery",
      "living liquidz", "tonique", "nightclub", "pub", "bar", "cocktail",
    ],
  },
  {
    category: "Groceries & Essentials",
    keywords: [
      "blinkit", "zepto", "instamart", "bigbasket", "bbdaily", "milkbasket",
      "country delight", "licious", "freshtohome", "dmart", "d-mart", "jiomart",
      "flipkart minutes", "nature basket", "spencers", "reliance smart", "reliance fresh",
      "more supermarket", "ratnadeep", "vijetha", "spar hypermarket", "mother dairy",
      "amul", "nandini", "grocery", "groceries", "supermarket", "bazaar", "vegetables", "veggies",
      "fruits", "milk", "dairy", "bread", "provisions", "kirana", "ration", "eggs",
      "meat", "chicken", "poultry", "broilers", "fish", "mutton", "water can", "bisleri",
    ],
  },
  {
    category: "Vehicle & Servicing",
    keywords: [
      "car service", "bike service", "garage", "car wash", "auto care", "tyre",
      "tyres", "puncture", "wheel alignment", "service center", "servicing",
    ],
  },
  {
    category: "Transport & Fuel",
    keywords: [
      "uber", "ola", "rapido", "blusmart", "namma yatri", "porter", "meru", "taxi", "cab",
      "auto rickshaw", "autorickshaw", "rickshaw", "metro", "bmrc", "dmrc", "bmtc",
      "maha metro", "bus", "train", "irctc", "petrol", "diesel", "cng", "ev charging",
      "shell", "hpcl", "bpcl", "iocl", "indianoil", "indian oil", "bharat petroleum",
      "nayara", "jio-bp", "fuel", "bunk", "petrol bunk", "gas station", "parking", "toll", "fastag",
    ],
  },
  {
    category: "Travel & Vacations",
    keywords: [
      "indigo", "air india", "vistara", "akasa", "spicejet", "makemytrip",
      "goibibo", "cleartrip", "easemytrip", "yatra", "ixigo", "redbus", "abhibus",
      "airbnb", "oyo", "treebo", "fabhotels", "marriott", "taj hotels", "booking.com",
      "agoda", "flight", "airline", "airport", "lounge", "resort", "vacation",
      "trip", "holiday", "visa fee", "passport",
    ],
  },
  {
    category: "Utilities & Bills",
    keywords: [
      "electricity", "electric", "power bill", "bescom", "tneb", "tangedco", "msedcl",
      "mahavitaran", "tata power", "adani electricity", "torrent power", "bses", "cesc",
      "water bill", "bwssb", "lpg", "cylinder", "indane", "hp gas", "bharat gas",
      "piped gas", "igl", "mgl", "adani gas", "mahanagar gas", "wifi", "broadband",
      "jiofiber", "airtel xstream", "act fibernet", "hathway", "excitel", "bsnl",
      "airtel", "jio", "vodafone", "vi postpaid", "mobile recharge", "postpaid",
      "prepaid", "recharge", "dth", "tata play", "dish tv",
    ],
  },
  {
    category: "Housing & Rent",
    keywords: [
      "rent", "house rent", "pg rent", "flat rent", "room rent", "nobroker",
      "mygate", "apnacomplex", "society bill", "society maintenance", "housing",
      "security deposit", "brokerage", "landlord",
    ],
  },
  {
    category: "Home & Maintenance",
    keywords: [
      "plumber", "electrician", "carpenter", "urban company", "urbanclap",
      "hardware", "paints", "cleaning", "maid", "housekeeping", "laundry",
      "dry clean", "pest control", "ac service", "ro service", "ikea",
      "pepperfry", "urban ladder", "wakefit", "maintenance",
    ],
  },
  {
    category: "Health & Medical",
    keywords: [
      "pharmacy", "chemist", "medical", "medicine", "meds", "apollo", "medplus",
      "1mg", "tata 1mg", "pharmeasy", "netmeds", "truemeds", "doctor", "clinic",
      "hospital", "hosp", "hospi", "healthcare", "fortis", "max hospital", "max healthcare", "manipal", "medanta",
      "narayana", "narayani", "kauvery", "miot", "sakthi amma", "sri sakth", "health", "dental", "dentist", "lab test", "thyrocare",
      "lal path", "metropolis", "healthians", "diagnost", "pathology", "checkup", "scans", "scan", "mri", "x-ray", "xray",
      "ultrasound", "medicos", "dispensary", "surgical", "nethralaya", "medicare", "lifecare", "multispeciality", "maternity", "consultation", "opd",
      "lenskart", "opticals", "practo",
    ],
  },
  {
    category: "Fitness & Sports",
    keywords: [
      "gym", "cult.fit", "cultfit", "curefit", "anytime fitness", "gold's gym",
      "fitpass", "healthifyme", "fitness", "workout", "yoga", "decathlon",
      "badminton", "swimming",
    ],
  },
  {
    category: "Subscriptions & SaaS",
    keywords: [
      "spotify", "apple music", "youtube", "yt premium", "icloud",
      "google one", "google workspace", "google play", "apple.com", "app store",
      "chatgpt", "openai", "claude", "anthropic", "perplexity", "midjourney",
      "cursor", "github", "vercel", "supabase", "cloudflare", "digitalocean",
      "aws", "canva", "notion", "figma", "adobe", "zoom", "slack", "dropbox",
      "godaddy", "namecheap", "microsoft 365", "subscription",
    ],
  },
  {
    category: "Entertainment & OTT",
    keywords: [
      "netflix", "prime video", "amazon prime", "hotstar", "jiohotstar", "jiocinema",
      "sonyliv", "zee5", "bookmyshow", "pvr", "inox", "cinepolis", "movie",
      "cinema", "concert", "event", "game", "gaming", "steam", "playstation",
      "xbox", "nintendo", "bowling", "club", "amusement",
    ],
  },
  {
    category: "Electronics & Gadgets",
    keywords: [
      "croma", "reliance digital", "vijay sales", "apple store", "iphone",
      "ipad", "macbook", "laptop", "mobile phone", "smartphone", "oneplus",
      "samsung", "earbuds", "airpods", "headphones", "charger", "cable",
      "electronics", "camera", "keyboard", "mouse", "monitor", "ssd",
    ],
  },
  {
    category: "Beauty & Skincare",
    keywords: [
      "nykaa", "sephora", "mamaearth", "minimalist", "sugar cosmetics", "purplle",
      "tirabeauty", "plum goodness", "mcaffeine", "forest essentials", "skincare",
      "cosmetics", "makeup", "lipstick", "serum", "sunscreen", "perfume", "fragrance",
    ],
  },
  {
    category: "Personal Care & Grooming",
    keywords: [
      "salon", "saloon", "spa", "haircut", "barber", "parlour", "parlor",
      "grooming", "facial", "manicure", "pedicure", "looks salon", "toni & guy", "enrich",
    ],
  },
  {
    category: "Family & Child Care",
    keywords: [
      "firstcry", "hamleys", "diapers", "baby food", "daycare", "creche", "pediatric",
    ],
  },
  {
    category: "Gifts & Celebrations",
    keywords: [
      "ferns n petals", "fnp", "igp", "archies", "gift", "present",
      "birthday", "anniversary", "flowers", "bouquet",
    ],
  },
  {
    category: "Charity & Community",
    keywords: [
      "donation", "charity", "ngo", "ketto", "milaap", "temple", "gurudwara",
      "church", "relief fund",
    ],
  },
  {
    category: "Office & Coworking",
    keywords: [
      "wework", "awfis", "cowrks", "innov8", "coworking", "co-working", "workspace",
    ],
  },
  {
    category: "Books & Courses",
    keywords: [
      "udemy", "coursera", "edx", "audible", "kindle", "books", "bookstore",
      "crossword", "stationery", "leetcode", "brilliant", "duolingo",
    ],
  },
  {
    category: "Education & Learning",
    keywords: [
      "course", "tuition", "fees", "school", "college", "university",
      "upgrad", "scaler", "unacademy", "physics wallah", "exam fee", "coaching",
    ],
  },
  {
    category: "Hobbies & Creative",
    keywords: [
      "hobby", "art supplies", "guitar", "piano", "music class", "dance class",
      "pottery", "photography",
    ],
  },
  {
    category: "Shopping & Lifestyle",
    keywords: [
      "amazon", "flipkart", "myntra", "ajio", "meesho", "tata cliq",
      "zudio", "westside", "trends", "lifestyle", "shoppers stop", "pantaloons",
      "max fashion", "uniqlo", "h&m", "zara", "decathlon", "nike", "adidas",
      "puma", "bata", "tanishq", "kalyan", "malabar", "shopping",
      "shop", "clothes", "shirt", "shoes", "bag", "apparel", "footwear", "garments",
      "silks", "textiles", "tailor", "jewellers",
    ],
  },
];

const SHORT_BOUNDARY_WORDS = new Set([
  "tea", "bar", "pub", "cab", "bus", "gym", "gas", "pg", "sip", "nps", "ppf",
  "lic", "aws", "jio", "pvr", "oyo", "lpg", "dth", "shop", "oil", "vet", "ngo",
  "fnp", "igp", "tds", "gst", "emi", "sgb",
]);

// Pre-compile one combined regex per category at module load for O(1) per-category matching
const COMPILED_CATEGORY_RULES: Array<{ category: string; regex: RegExp }> = RAW_CATEGORY_RULES.map(
  ({ category, keywords }) => {
    const parts = keywords.map((kw) => {
      const escaped = escapeRegExp(kw);
      if (SHORT_BOUNDARY_WORDS.has(kw) || (!kw.includes(" ") && /^[a-z0-9]/i.test(kw) && /[a-z0-9]$/i.test(kw))) {
        return `\\b${escaped}\\b`;
      }
      return escaped;
    });
    return {
      category,
      regex: new RegExp(`(?:${parts.join("|")})`, "i"),
    };
  }
);

export function inferExpenseCategory(text: string): string {
  const lower = (text || "").toLowerCase();
  if (!lower) return "Other & Contingency";
  for (const rule of COMPILED_CATEGORY_RULES) {
    if (rule.regex.test(lower)) {
      return rule.category;
    }
  }
  return "Other & Contingency";
}

function parseSmsDate(raw?: string | null): string | undefined {
  if (!raw) return undefined;
  const clean = raw.trim();
  const months: Record<string, string> = {
    jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06",
    jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12",
  };
  // Supports both "18-Nov-26" / "18 Nov 2026" and compact "18Nov26" (SBI SMS)
  const dMonY = clean.match(/\b(\d{1,2})[-/\s]?([a-zA-Z]{3,9})[-/\s]?(\d{2,4})\b/);
  if (dMonY) {
    const dayNum = Number(dMonY[1]);
    const mon = months[dMonY[2].slice(0, 3).toLowerCase()];
    const yr = dMonY[3].length === 2 ? `20${dMonY[3]}` : dMonY[3];
    if (mon && dayNum >= 1 && dayNum <= 31) {
      return `${yr}-${mon}-${dMonY[1].padStart(2, "0")}`;
    }
  }
  const dmy = clean.match(/\b(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})\b/);
  if (dmy) {
    const day = dmy[1].padStart(2, "0");
    const mon = dmy[2].padStart(2, "0");
    const yr = dmy[3].length === 2 ? `20${dmy[3]}` : dmy[3];
    if (Number(mon) >= 1 && Number(mon) <= 12 && Number(day) >= 1 && Number(day) <= 31) {
      return `${yr}-${mon}-${day}`;
    }
  }
  const iso = clean.match(/\b(\d{4})-(\d{2})-(\d{2})\b/);
  if (iso) return iso[0];
  return undefined;
}

const GATEWAY_PREFIX_RE = /^(?:RAZORPAY|RZPX|RZP|PAYU|PYU|PAYTM|CASHFREE|CF|BHARATPE|PINELABS|INSTAMOJO|INM|JUSPAY|STRIPE|GPAY|PP)\s*[*:/-]\s*/i;

function cleanMerchantSegment(raw: string): string {
  let s = raw
    .replace(/\b(?:on|at|dated?)\s+\d{1,2}[-/\s]?(?:[a-zA-Z]{3,9}|\d{1,2})[-/\s]?\d{2,4}.*$/i, "")
    .replace(/\b(?:avl|available|clear|closing)?\s*bal(?:ance)?[:\s].*$/i, "")
    .replace(/\b(?:upi\s*)?(?:ref(?:\s*no)?|refno|utr|rrn|txn\s*id)[:\s#-].*$/i, "")
    .replace(/\bnot\s+you\b.*$/i, "")
    .replace(/\((?:upi|imps|neft|card)[^)]*\)/gi, "")
    .trim();

  s = s.replace(GATEWAY_PREFIX_RE, "").trim();

  // Check if merchant segment contains a VPA handle e.g. swiggy@icici
  const vpaMatch = s.match(/([a-zA-Z0-9._+-]+)@[a-zA-Z0-9.-]+/);
  if (vpaMatch) {
    const handle = vpaMatch[1].toLowerCase().replace(/[^a-z0-9]/g, "");
    for (const [k, brand] of Object.entries(KNOWN_VPA_MERCHANTS)) {
      if (handle === k || handle.startsWith(k)) {
        return brand;
      }
    }
    const readableHandle = vpaMatch[1].replace(/[._-]+/g, " ").trim();
    if (readableHandle.length >= 2 && !/^\d+$/.test(readableHandle)) {
      return readableHandle.replace(/\b\w/g, (c) => c.toUpperCase());
    }
  }

  // Handle UPI/P2M/123456789012/SWIGGY/... or UPI/123456789012/SWIGGY or UPI-SWIGGY-...
  const upiSlash = s.match(/UPI\/(?:(?:P2M|P2P|P2A|DR|CR)\/)?\d{6,16}\/([^/\s]+)/i);
  if (upiSlash && upiSlash[1]) {
    s = upiSlash[1].replace(GATEWAY_PREFIX_RE, "").trim();
  } else {
    const upiDash = s.match(/UPI[-/]([A-Za-z][A-Za-z0-9\s*]{2,25})(?:[-/]|$)/i);
    if (upiDash && upiDash[1]) {
      s = upiDash[1].replace(GATEWAY_PREFIX_RE, "").trim();
    }
  }

  s = s.replace(/[.,;:!?-]+$/g, "").trim();
  if (!s) return "";
  return s
    .split(/\s+/)
    .map((w) => (w.length <= 3 && w === w.toUpperCase() ? w : w.charAt(0).toUpperCase() + w.slice(1).toLowerCase()))
    .join(" ");
}

function detectChannel(text: string): ParsedExpense["channel"] {
  const lower = text.toLowerCase();
  if (/\bupi\b|@[a-z]+/i.test(lower)) return "UPI";
  if (/\batm\b|withdrawn/i.test(lower)) return "ATM";
  if (/\b(?:credit\s*card|debit\s*card|pos)\b|\bcard\s+(?:xx+\d*|\*+\d*|no\.?|ending|\d{4})\b/i.test(lower)) {
    return "CARD";
  }
  if (/\b(?:neft|imps|rtgs|netbanking)\b/i.test(lower)) return "NETBANKING";
  if (/\bcash\b/i.test(lower)) return "CASH";
  return "OTHER";
}

function detectAccountQueryFromText(
  text: string,
  knownAccounts: AccountSummary[],
  channelHint?: ParsedExpense["channel"]
): string | undefined {
  const clean = text;
  const lower = clean.toLowerCase();

  // 1. Account / card last 4 digits: ending 1234, XX1234, **1234, A/c X5678, Card 9012
  const digitMatches = Array.from(
    clean.matchAll(/(?:ending(?:\s+with)?|a\/c(?:\s*no\.?)?|acct?|card(?:\s*no\.?)?|xx+|\*+|x)\s*[:-]*\s*[xX*]*(\d{4})\b/gi)
  );
  for (const m of digitMatches) {
    const digits = m[1];
    const matched = knownAccounts.find((a) => a.last_four && a.last_four === digits);
    if (matched) return matched.name;
  }

  // 2. Card vs Bank disambiguation along with brand name
  const prefersCard = channelHint === "CARD" || /\bcard\b/i.test(clean);
  let bestAcc: AccountSummary | undefined;
  let bestScore = 0;

  for (const acc of knownAccounts) {
    const accLower = acc.name.toLowerCase();
    let score = 0;

    const words = accLower
      .split(/\s+/)
      .filter((w) => w.length >= 2 && !ACCOUNT_STOP_WORDS.has(w));
    for (const w of words) {
      if (new RegExp(`\\b${escapeRegExp(w)}\\b`, "i").test(lower)) {
        score += 30;
      }
    }

    if (score > 0) {
      const isCardAcc = /card/i.test(acc.type) || /card/i.test(acc.name);
      if (prefersCard && isCardAcc) score += 20;
      if (!prefersCard && !isCardAcc) score += 10;
      if (score > bestScore) {
        bestScore = score;
        bestAcc = acc;
      }
    }
  }
  if (bestAcc) return bestAcc.name;

  // 3. Fallback: literal account name or known bank token
  const literalMatch = knownAccounts.find((a) => new RegExp(`\\b${escapeRegExp(a.name)}\\b`, "i").test(clean));
  if (literalMatch) return literalMatch.name;

  for (const bank of KNOWN_BANK_NAMES) {
    if (new RegExp(`\\b${escapeRegExp(bank)}\\b`, "i").test(lower)) {
      return bank.toUpperCase();
    }
  }

  return undefined;
}

/**
 * Parses natural language, iOS Shortcuts, Telegram/WhatsApp chat, and Indian bank SMS alerts.
 */
export function parseExpenseMessage(text: string, knownAccounts: AccountSummary[] = []): ParsedExpense {
  const clean = (text || "").trim().replace(/\s+/g, " ");
  if (!clean) {
    return {
      amount: 0,
      title: "",
      category: "Other & Contingency",
      rawText: "",
    };
  }

  const channel = detectChannel(clean);
  const parsedDate = parseSmsDate(clean);
  const refMatch =
    clean.match(/\b(?:upi\s*)?(?:ref(?:\s*no)?|refno|utr|rrn)[:\s#-]*([A-Za-z0-9]{6,22})\b/i) ||
    clean.match(/\b(?:UPI|IMPS)[:/](?:(?:P2M|P2P|DR|CR)\/)?([0-9]{8,16})\b/i);
  const reference = refMatch?.[1];

  let amount = 0;
  let title = "";
  let matchedAccountQuery = detectAccountQueryFromText(clean, knownAccounts, channel);

  const isDebitSMS =
    /(?:debited|spent|paid|sent|withdrawn|charged|purchase\s+of|txn\s+of)/i.test(clean) &&
    /(?:a\/c|ac\b|acct|account|card|upi|vpa|rs\.?|inr|₹|avl\s*bal|bal\b)/i.test(clean);

  if (isDebitSMS) {
    const mVerb = clean.match(SMS_VERB_AMT_RE);
    const mPre = clean.match(SMS_PREFIX_VERB_AMT_RE);
    if (mVerb) {
      amount = parseFormattedNumber(mVerb[1]);
    } else if (mPre) {
      amount = parseFormattedNumber(mPre[1]);
    }

    if (amount <= 0) {
      const withoutBal = clean.replace(/\b(?:avl|available|clear|closing)?\s*bal(?:ance)?[:\s].*$/i, "");
      amount = extractAmountFromText(withoutBal).amount;
    }

    // ICICI/Axis style: "... debited for Rs 1,200.00 on 18-Nov-26; BLINKIT credited. UPI:631982736122"
    const iciciCreditedMerch = clean.match(/;\s*([A-Za-z0-9@._*&/\s-]{2,45}?)\s+credited\b/i);
    if (iciciCreditedMerch?.[1]) {
      const cleaned = cleanMerchantSegment(iciciCreditedMerch[1]);
      if (cleaned && !/^(?:your|a\/c|account|card|upi)$/i.test(cleaned)) {
        title = cleaned;
      }
    }

    // Standard Indian bank SMS merchant extraction ("at ZEPTO", "trf to SWIGGY", "Info: UPI/...", "VPA swiggy@icici")
    if (!title) {
      const merchantRe =
        /(?:\b(?:at|trf\s+to|to|towards|for|merchant)\b|info[:\s-]+|vpa\s+)\s*([A-Za-z0-9@._*&/ -]{2,65}?)(?=\s+(?:on\s+\d|via\s+|from\s+|using\s+|avl\s*bal|bal\b|\(?(?:ref|refno|upi\s*ref|utr|rrn|if\s+not)\b|not\s+you|$)|\.UPI\b|[.;]|$)/i;
      const mMerch = clean.match(merchantRe);
      if (mMerch && mMerch[1]) {
        const cleaned = cleanMerchantSegment(mMerch[1]);
        if (cleaned && !/^(?:your|a\/c|account|card|upi|date)$/i.test(cleaned)) {
          title = cleaned;
        }
      }
    }

    if (!title) {
      const vpaFallback = clean.match(/([a-zA-Z0-9._+-]+@[a-zA-Z0-9.-]+)/);
      if (vpaFallback) {
        title = cleanMerchantSegment(vpaFallback[1]);
      }
    }
  } else {
    // Conversational / natural input: "Dinner 750 HDFC", "1,25,000 laptop SBI", "Spent 350 for lunch on HDFC"
    const withoutBal = clean.replace(/\b(?:avl|available)?\s*bal(?:ance)?[:\s].*$/i, "");
    const extracted = extractAmountFromText(withoutBal);
    amount = extracted.amount;
  }

  // Title fallback for conversational text or SMS without explicit "at MERCHANT"
  let cleanTitle = title;
  if (!cleanTitle) {
    let working = clean
      .replace(/\b(?:avl|available|clear|closing)?\s*bal(?:ance)?[:\s].*$/i, "")
      .replace(/\b(?:upi\s*)?(?:ref(?:\s*no)?|refno|utr|rrn)[:\s#-]*[A-Za-z0-9]{6,22}\b/gi, "");

    working = working.replace(AMT_STRIP_RE, " ");

    working = working
      .replace(/\b(?:on|via|using|with|from|to|in)\s+(?:my\s+)?(?:(?!\b(?:on|via|using|with|from|to|in|for|at)\b)[a-zA-Z0-9]){1,18}(?:\s+(?:(?!\b(?:on|via|using|with|from|to|in|for|at)\b)[a-zA-Z0-9]){1,18}){0,2}\s+(?:bank|account|card|a\/c|cash)\b/gi, " ")
      .replace(/\bending(?:\s+with)?\s+[xX*]?\d{4}\b/gi, " ")
      .replace(/\b(?:xx+|\*+|a\/c\s*no\.?)\s*\d{4,}\b/gi, " ")
      .replace(/\b\d{1,2}[-/\s]?(?:[a-zA-Z]{3,9}|\d{1,2})[-/\s]?\d{2,4}\b/g, " ");

    if (matchedAccountQuery) {
      for (const word of matchedAccountQuery.split(/\s+/)) {
        if (word.length >= 2) {
          working = working.replace(new RegExp(`\\b${escapeRegExp(word)}\\b`, "gi"), " ");
        }
      }
    }

    for (const acc of knownAccounts) {
      const bankWords = acc.name
        .toLowerCase()
        .split(/\s+/)
        .filter((w) => w.length >= 3 && !ACCOUNT_STOP_WORDS.has(w));
      for (const bw of bankWords) {
        working = working.replace(new RegExp(`\\b${escapeRegExp(bw)}\\b`, "gi"), " ");
      }
      if (acc.last_four) {
        working = working.replace(new RegExp(`\\b${escapeRegExp(acc.last_four)}\\b`, "gi"), " ");
      }
    }

    for (const bank of KNOWN_BANK_NAMES) {
      working = working.replace(new RegExp(`\\b${escapeRegExp(bank)}\\b`, "gi"), " ");
    }

    const words = working
      .replace(/[^\w\s&@'-]/g, " ")
      .split(/\s+/)
      .filter((w) => w.length > 0 && !STOP_WORDS.has(w.toLowerCase()) && !/^\d+$/.test(w));

    cleanTitle = words.join(" ").trim();
  }

  const category = inferExpenseCategory(`${cleanTitle} ${clean}`);

  if (!cleanTitle) {
    cleanTitle = category === "Other & Contingency" ? "Expense" : `${category.split(" ")[0]} Expense`;
  } else if (cleanTitle.length > 0) {
    cleanTitle = cleanMerchantSegment(cleanTitle) || cleanTitle.charAt(0).toUpperCase() + cleanTitle.slice(1);
  }

  if (!matchedAccountQuery) {
    matchedAccountQuery = detectAccountQueryFromText(clean, knownAccounts, channel);
  }

  return {
    amount: Number.isNaN(amount) || !Number.isFinite(amount) ? 0 : Number(amount.toFixed(2)),
    title: cleanTitle,
    category,
    accountQuery: matchedAccountQuery,
    rawText: clean,
    ...(reference ? { reference } : {}),
    ...(parsedDate ? { parsedDate } : {}),
    ...(channel && channel !== "OTHER" ? { channel } : {}),
  };
}

/**
 * Scores and matches a parsed account query against user's accounts.
 * Gracefully falls back to Cash or first active account if no signal matches.
 */
export function matchAccount(
  query: string | undefined,
  accounts: AccountSummary[]
): AccountSummary | undefined {
  if (!accounts || accounts.length === 0) return undefined;

  const cashFallback = () =>
    accounts.find((a) => a.name.toLowerCase().includes("cash") || a.type.toLowerCase().includes("cash")) ||
    accounts[0];

  if (!query || !query.trim()) {
    return cashFallback();
  }

  const q = query.toLowerCase().trim();
  const prefersCard = /\b(?:card|cc)\b/i.test(q);
  const prefersBank = /\b(?:savings|current|salary|bank|a\/c)\b/i.test(q);

  let best: AccountSummary | undefined;
  let bestScore = 0;

  for (const acc of accounts) {
    const nameLower = acc.name.toLowerCase();
    const typeLower = acc.type.toLowerCase();
    const isCard = typeLower.includes("card") || nameLower.includes("card");
    let score = 0;

    if (nameLower === q) score += 100;
    if (acc.last_four && acc.last_four.toLowerCase() === q) score += 90;
    if (nameLower.includes(q) || q.includes(nameLower)) score += 60;

    const words = nameLower
      .split(/\s+/)
      .filter((w) => w.length >= 3 && !ACCOUNT_STOP_WORDS.has(w));
    for (const w of words) {
      if (new RegExp(`\\b${escapeRegExp(w)}\\b`, "i").test(q) || w === q) {
        score += 35;
      } else if (q.includes(w) || w.includes(q)) {
        score += 20;
      }
    }

    if (q.includes("cash") && (nameLower.includes("cash") || typeLower.includes("cash"))) {
      score += 45;
    }

    if (score > 0) {
      if (prefersCard && isCard) score += 20;
      if (prefersBank && !isCard) score += 15;
      if (score > bestScore) {
        bestScore = score;
        best = acc;
      }
    }
  }

  if (best) {
    return best;
  }

  if (prefersCard || prefersBank || /\d{3,4}/.test(q)) {
    return undefined;
  }

  return cashFallback();
}
