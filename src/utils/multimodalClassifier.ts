import { normalizeCategoryName } from "@/utils/categoryTaxonomy";

export interface MultimodalPrediction {
  category: string;
  confidence: number;
  margin: number;
  margin_top2: number;
  entropy: number;
  needs_user_confirmation: boolean;
  matchedFeatures: number;
  source: "user_calibrated_ml" | "seed_ml";
}

export interface LabeledTransactionExample {
  title?: string | null;
  narration?: string | null;
  amount?: number | string | null;
  date?: string | null;
  category?: string | null;
}

const BOILERPLATE_TOKENS = new Set([
  "upi", "imps", "neft", "rtgs", "nach", "ach", "ecs", "pos", "ecom", "atm", "inb",
  "dr", "cr", "wdl", "tfr", "dep", "tx", "txn", "trf", "pay", "payment", "paid",
  "to", "from", "by", "via", "for", "the", "and", "of", "in", "on", "at", "ref",
  "note", "order", "transfer", "bank", "india", "ltd", "pvt", "private", "limited",
  "p2m", "p2p", "p2a", "okicici", "okhdfcbank", "okaxis", "oksbi", "ybl", "ibl",
  "axl", "ptybl", "paytm", "icici", "hdfc", "hdfcbank", "axis", "axisbank", "sbi",
  "kotak", "indus", "yesbank", "federal", "apl", "rapl", "barodampay", "paytmqr",
  "bharatpe", "phonepe", "gpay", "misc", "other", "remarks", "na", "rrn", "utr",
]);

const GENERIC_SKIP_CATEGORIES = new Set([
  "other & contingency",
  "other expense",
  "other inflow",
  "other",
  "unknown",
  "uncategorized",
  "cash & atm",
  "person-to-person",
  "payment gateway",
]);

function normalizeText(text: string): string {
  let clean = String(text || "").toLowerCase();
  clean = clean.replace(/\b[a-z]{4}0[a-z0-9]{6}\b/g, " ");
  clean = clean.replace(/@[a-z0-9.-]{2,32}\b/g, " ");
  clean = clean.replace(/\b\d{4,}\b/g, " ");
  clean = clean.replace(/[@._/*|-]+/g, " ");
  clean = clean.replace(/[^a-z0-9\s]+/g, " ");
  return clean.replace(/\s+/g, " ").trim();
}

/**
 * Normalizes a banking narration or merchant string by stripping UPI/IMPS/NEFT/RTGS
 * boilerplate, VPA @bank suffixes, IFSC codes, and numeric references.
 */
export function normalizeMerchantText(text: string): string {
  const norm = normalizeText(text);
  if (!norm) return "";
  return norm
    .split(" ")
    .filter((t) => t.length >= 2 && !/^\d+$/.test(t) && !BOILERPLATE_TOKENS.has(t))
    .join(" ");
}

export function extractMultimodalFeatures(
  text: string,
  options?: { amount?: number | string | null; date?: string | null; rawInput?: string | null }
): string[] {
  const feats: string[] = [];
  const rawLower = String(options?.rawInput || text || "").toLowerCase();
  const norm = normalizeText(text);

  if (norm) {
    const words = norm
      .split(" ")
      .filter((t) => t.length >= 2 && !t.match(/^\d+$/) && !BOILERPLATE_TOKENS.has(t));

    for (const w of words) {
      feats.push(`w:${w}`);
    }
    for (let i = 0; i < words.length - 1; i++) {
      feats.push(`b:${words[i]}_${words[i + 1]}`);
    }

    const compact = words.join("");
    if (compact.length >= 3) {
      for (const n of [3, 4, 5]) {
        if (compact.length >= n) {
          for (let i = 0; i <= compact.length - n; i++) {
            feats.push(`c${n}:${compact.slice(i, i + n)}`);
          }
        }
      }
    }
  }

  // Numerical amount priors (strong behavioral disambiguation signal)
  const amt = Number(options?.amount);
  if (Number.isFinite(amt) && amt > 0) {
    if (amt <= 150) feats.push("amt:micro_le150");
    else if (amt <= 600) feats.push("amt:small_150_600");
    else if (amt <= 3000) feats.push("amt:mid_600_3k");
    else if (amt <= 15000) feats.push("amt:large_3k_15k");
    else feats.push("amt:high_gt15k");

    if (amt >= 1000 && amt % 500 === 0) {
      feats.push("amt:round_500");
    }
  }

  // Calendar cycle priors (start-of-month rent/EMI/SIP vs mid-month vs weekend dining/entertainment)
  if (options?.date && /^\d{4}-\d{2}-\d{2}/.test(options.date)) {
    const iso = options.date.slice(0, 10);
    const [y, m, d] = iso.split("-").map(Number);
    if (d >= 1 && d <= 10) feats.push("cal:early_month_1_10");
    else if (d >= 11 && d <= 20) feats.push("cal:mid_month_11_20");
    else feats.push("cal:late_month_21_31");

    const dt = new Date(Date.UTC(y, m - 1, d));
    const dow = dt.getUTCDay();
    if (dow === 0 || dow === 6) {
      feats.push("cal:weekend");
    } else {
      feats.push("cal:weekday");
    }
  }

  // Payment channel cues
  if (/\b(?:pos|swipe|card\s+purchase)\b/.test(rawLower)) feats.push("ch:pos");
  else if (/\b(?:neft|imps|rtgs|nach|ecs|mandate)\b/.test(rawLower)) feats.push("ch:bank_rail");
  else if (/\b(?:atw|atm\s*wdl|cash\s*withdrawal)\b/.test(rawLower)) feats.push("ch:atm");
  else if (/\bupi\b|@[a-z]{2,}/.test(rawLower)) feats.push("ch:upi");

  return feats;
}

const INDIAN_SEED_TRAINING_SAMPLES: Array<[string, string, number?, string?]> = [
  // Food & Dining
  ["swiggy order food delivery", "Food & Dining", 320],
  ["zomato online food order", "Food & Dining", 290],
  ["starbucks coffee cafe", "Food & Dining", 380],
  ["third wave coffee roasters", "Food & Dining", 260],
  ["chai sutta bar tea snacks", "Food & Dining", 65],
  ["udupi darshini restaurant tiffin", "Food & Dining", 140],
  ["dominos pizza hut burger king kfc", "Food & Dining", 540],
  ["haldirams bikanervala sweets restaurant", "Food & Dining", 450],
  // Groceries & Essentials
  ["blinkit grofers quick commerce", "Groceries & Essentials", 480],
  ["zepto instant grocery delivery", "Groceries & Essentials", 390],
  ["swiggy instamart groceries", "Groceries & Essentials", 620],
  ["bigbasket bb daily milk vegetables", "Groceries & Essentials", 950],
  ["dmart avenue supermarts kirana", "Groceries & Essentials", 2100],
  ["reliance smart fresh supermarket", "Groceries & Essentials", 1450],
  ["mother dairy milk vegetables fruits store", "Groceries & Essentials", 180],
  // Transport & Fuel
  ["uber india rides cab trip", "Transport & Fuel", 260],
  ["ola cabs ani technologies ride", "Transport & Fuel", 240],
  ["rapido bike taxi auto ride", "Transport & Fuel", 95],
  ["namma yatri auto metro bmrc", "Transport & Fuel", 80],
  ["indian oil hpcl bpcl petrol pump fuel", "Transport & Fuel", 1800],
  ["fastag nhai toll recharge", "Transport & Fuel", 500],
  ["irctc railway ticket booking", "Transport & Fuel", 920],
  // Utilities & Bills
  ["bescom electricity bill power", "Utilities & Bills", 1850, "2026-12-05"],
  ["tata power adani electricity msebl", "Utilities & Bills", 2400],
  ["airtel postpaid fiber recharge monthly plan", "Utilities & Bills", 899, "2026-12-05"],
  ["jiofiber reliance jio broadband monthly plan", "Utilities & Bills", 1178, "2026-12-05"],
  ["act fibernet hathway broadband", "Utilities & Bills", 1049],
  ["indane hp gas bharatgas cylinder lpg", "Utilities & Bills", 950],
  ["mahanagar gas igl piped gas water bill", "Utilities & Bills", 780],
  // Health & Medical
  ["apollo pharmacy medical store medicine", "Health & Medical", 640],
  ["pharmeasy 1mg netmeds medplus pharmacy", "Health & Medical", 820],
  ["thyrocare lal pathlabs diagnostic blood test", "Health & Medical", 1400],
  ["fortis manipal max hospital clinic doctor consultation", "Health & Medical", 1500],
  ["dental clinic opticals lenskart specs", "Health & Medical", 1900],
  // Entertainment & OTT / Subscriptions
  ["netflix spotify hotstar disney prime video monthly plan", "Entertainment & OTT", 649, "2026-12-05"],
  ["bookmyshow pvr inox multiplex cinema movie", "Entertainment & OTT", 720],
  ["youtube premium apple icloud google one monthly plan", "Subscriptions & SaaS", 195, "2026-12-05"],
  ["chatgpt openai anthropic claude github subscription plan", "Subscriptions & SaaS", 1700, "2026-12-05"],
  // Shopping & Lifestyle
  ["amazon in retail marketplace shopping", "Shopping & Lifestyle", 1650],
  ["flipkart internet shopping order", "Shopping & Lifestyle", 1950],
  ["myntra ajio nykaa fashion apparel", "Shopping & Lifestyle", 2200],
  ["zara hnm uniqlo westside lifestyle clothing", "Shopping & Lifestyle", 3400],
  // Electronics & Gadgets
  ["croma reliance digital vijay sales electronics", "Electronics & Gadgets", 8900],
  ["apple store imagine unicorn gadget laptop", "Electronics & Gadgets", 14500],
  // Housing & Rent
  ["monthly house rent flat maintenance owner", "Housing & Rent", 22000, "2026-12-03"],
  ["nobroker society maintenance mygate", "Housing & Rent", 4500, "2026-12-05"],
  // Debt & Loan EMI
  ["bajaj finance hdfc loan emi nach mandate", "Debt & Loan EMI", 12500, "2026-12-05"],
  ["credit card bill payment cred hdfc sbi card", "Debt & Loan EMI", 18000, "2026-12-07"],
  // Investments & Wealth
  ["zerodha broking groww sip mutual fund clearing", "Investments & Wealth", 10000, "2026-12-05"],
  ["kuvera coin iccl nse clearing corporation sip", "Investments & Wealth", 5000, "2026-12-10"],
  // Insurance
  ["hdfc ergo icici lombard star health insurance premium", "Insurance & Protection", 9500],
  ["lic of india term life insurance premium", "Insurance & Protection", 12000],
  // Travel
  ["indigo air india vistara akasa flight ticket", "Travel & Vacations", 6500],
  ["makemytrip goibibo cleartrip hotel booking", "Travel & Vacations", 4800],
  // Fitness & Sports
  ["cultfit curefit gold gym fitness membership", "Fitness & Sports", 2200],
  ["decathlon sports equipment", "Fitness & Sports", 1800],
];

interface ModelState {
  vocab: Set<string>;
  docFreq: Map<string, number>;
  classDocCounts: Map<string, number>;
  classTokenCounts: Map<string, Map<string, number>>;
  classTotalTokens: Map<string, number>;
  totalDocs: number;
}

function createEmptyState(): ModelState {
  return {
    vocab: new Set<string>(),
    docFreq: new Map<string, number>(),
    classDocCounts: new Map<string, number>(),
    classTokenCounts: new Map<string, Map<string, number>>(),
    classTotalTokens: new Map<string, number>(),
    totalDocs: 0,
  };
}

function addSampleToState(
  state: ModelState,
  text: string,
  category: string,
  weight: number,
  options?: { amount?: number | string | null; date?: string | null }
): void {
  const feats = extractMultimodalFeatures(text, {
    amount: options?.amount,
    date: options?.date,
    rawInput: text,
  });
  if (feats.length === 0) return;

  const normCat = normalizeCategoryName(category);
  state.totalDocs += weight;
  state.classDocCounts.set(normCat, (state.classDocCounts.get(normCat) || 0) + weight);

  let tokMap = state.classTokenCounts.get(normCat);
  if (!tokMap) {
    tokMap = new Map<string, number>();
    state.classTokenCounts.set(normCat, tokMap);
  }

  const counts = new Map<string, number>();
  for (const f of feats) {
    counts.set(f, (counts.get(f) || 0) + 1);
  }

  const seenDoc = new Set<string>();
  for (const [feat, tf] of counts.entries()) {
    const tfW = (1 + Math.log(tf)) * weight;
    tokMap.set(feat, (tokMap.get(feat) || 0) + tfW);
    state.classTotalTokens.set(normCat, (state.classTotalTokens.get(normCat) || 0) + tfW);
    state.vocab.add(feat);
    if (!seenDoc.has(feat)) {
      state.docFreq.set(feat, (state.docFreq.get(feat) || 0) + 1);
      seenDoc.add(feat);
    }
  }
}

let cachedSeedState: ModelState | null = null;
function getSeedState(): ModelState {
  if (cachedSeedState) return cachedSeedState;
  const s = createEmptyState();
  for (const [text, cat, amt, dt] of INDIAN_SEED_TRAINING_SAMPLES) {
    addSampleToState(s, text, cat, 1.0, { amount: amt, date: dt });
  }
  cachedSeedState = s;
  return s;
}

function getFeatureBoost(feat: string): number {
  if (feat.startsWith("w:") || feat.startsWith("b:")) return 1.15;
  if (feat.startsWith("amt:") || feat.startsWith("cal:")) return 0.9;
  return 0.7;
}

/**
 * Multimodal Online Hybrid ML Classifier (Word + Bigram + Char N-gram + Amount + Calendar + Channel)
 * Combines seeded Indian fintech priors with per-user online personalization learned from history.
 */
export class MultimodalTransactionClassifier {
  private readonly userState: ModelState;
  private readonly seedState: ModelState;
  private readonly alpha = 0.25;
  private hasUserTraining = false;

  constructor(labeledExamples: LabeledTransactionExample[] = []) {
    this.seedState = getSeedState();
    this.userState = createEmptyState();

    for (const ex of labeledExamples) {
      const rawCat = String(ex.category || "").trim();
      const cat = normalizeCategoryName(rawCat);
      if (!cat || GENERIC_SKIP_CATEGORIES.has(cat.toLowerCase())) continue;
      const exText = String(ex.narration || ex.title || "").trim();
      if (exText.length < 2) continue;
      addSampleToState(this.userState, exText, cat, 3.0, {
        amount: ex.amount,
        date: ex.date,
      });
      this.hasUserTraining = true;
    }
  }

  predict(
    narration: string,
    options?: {
      amount?: number | string | null;
      date?: string | null;
      minConfidence?: number;
      minMargin?: number;
      minMatchedFeatures?: number;
    }
  ): MultimodalPrediction | null {
    const minConfidence = options?.minConfidence ?? 0.68;
    const minMargin = options?.minMargin ?? 0.14;
    const minMatchedFeatures = options?.minMatchedFeatures ?? 3;

    const feats = extractMultimodalFeatures(narration, {
      amount: options?.amount,
      date: options?.date,
      rawInput: narration,
    });
    const textFeats = feats.filter((f) => !f.startsWith("amt:") && !f.startsWith("cal:") && !f.startsWith("ch:"));
    if (textFeats.length < 2) return null;

    const knownTextHits = textFeats.filter(
      (f) => this.seedState.vocab.has(f) || this.userState.vocab.has(f)
    ).length;
    if (knownTextHits < minMatchedFeatures) return null;

    const categories = new Set<string>([
      ...this.seedState.classDocCounts.keys(),
      ...this.userState.classDocCounts.keys(),
    ]);
    if (categories.size === 0) return null;

    const combinedVocabSize = Math.max(
      1,
      new Set([...this.seedState.vocab, ...this.userState.vocab]).size
    );
    const totalDocs = this.seedState.totalDocs + this.userState.totalDocs;

    const featCounts = new Map<string, number>();
    for (const f of feats) featCounts.set(f, (featCounts.get(f) || 0) + 1);

    // Precompute query TF-IDF vector for Cosine Prototype similarity
    const qTfidf = new Map<string, number>();
    let qNormSq = 0;
    for (const [feat, qTf] of featCounts.entries()) {
      if (!this.seedState.vocab.has(feat) && !this.userState.vocab.has(feat)) continue;
      const df =
        (this.seedState.docFreq.get(feat) || 0) +
        (this.userState.docFreq.get(feat) || 0);
      const idf = Math.min(3.5, Math.log((1 + totalDocs) / (1 + df)) + 1.0);
      const featBoost = getFeatureBoost(feat);
      const wq = (1 + Math.log(qTf)) * idf * featBoost;
      qTfidf.set(feat, wq);
      qNormSq += wq * wq;
    }
    const qNorm = qNormSq > 0 ? Math.sqrt(qNormSq) : 1;

    // Global feature counts for Complement Naive Bayes adjustment
    const globalFeatTotals = new Map<string, number>();
    let globalAllTokens = 0;
    for (const cat of categories) {
      globalAllTokens +=
        (this.seedState.classTotalTokens.get(cat) || 0) +
        (this.userState.classTotalTokens.get(cat) || 0);
    }
    for (const feat of qTfidf.keys()) {
      let sum = 0;
      for (const cat of categories) {
        sum +=
          (this.seedState.classTokenCounts.get(cat)?.get(feat) || 0) +
          (this.userState.classTokenCounts.get(cat)?.get(feat) || 0);
      }
      globalFeatTotals.set(feat, sum);
    }

    const logScores: Array<{
      category: string;
      logScore: number;
      hits: number;
      textHits: number;
      wordHits: number;
      userHits: number;
      cosineSim: number;
    }> = [];

    for (const cat of categories) {
      const priorCount =
        (this.seedState.classDocCounts.get(cat) || 0) +
        (this.userState.classDocCounts.get(cat) || 0) +
        0.5;
      let logProb = Math.log(priorCount / (totalDocs + 0.5 * categories.size));
      let compLogPenalty = 0;

      const catTotalTokens =
        (this.seedState.classTotalTokens.get(cat) || 0) +
        (this.userState.classTotalTokens.get(cat) || 0);
      const denom = catTotalTokens + this.alpha * combinedVocabSize;
      const compDenom = Math.max(1, globalAllTokens - catTotalTokens + this.alpha * combinedVocabSize);

      const seedCatMap = this.seedState.classTokenCounts.get(cat);
      const userCatMap = this.userState.classTokenCounts.get(cat);

      // Cosine Prototype similarity against category centroid
      let dotProd = 0;
      let protoNormSq = 0;
      const protoKeys = new Set<string>([
        ...(seedCatMap ? seedCatMap.keys() : []),
        ...(userCatMap ? userCatMap.keys() : []),
      ]);
      for (const pFeat of protoKeys) {
        const pTok = (seedCatMap?.get(pFeat) || 0) + (userCatMap?.get(pFeat) || 0);
        if (pTok <= 0) continue;
        const pDf =
          (this.seedState.docFreq.get(pFeat) || 0) +
          (this.userState.docFreq.get(pFeat) || 0);
        const pIdf = Math.min(3.5, Math.log((1 + totalDocs) / (1 + pDf)) + 1.0);
        const pBoost = getFeatureBoost(pFeat);
        const pW = pTok * pIdf * pBoost;
        protoNormSq += pW * pW;
        const qW = qTfidf.get(pFeat);
        if (qW) dotProd += qW * pW;
      }
      const protoNorm = protoNormSq > 0 ? Math.sqrt(protoNormSq) : 1;
      const cosineSim = dotProd / (qNorm * protoNorm);

      let catHits = 0;
      let catTextHits = 0;
      let catWordHits = 0;
      let userHits = 0;

      for (const [feat, qTf] of featCounts.entries()) {
        if (!this.seedState.vocab.has(feat) && !this.userState.vocab.has(feat)) continue;

        const df =
          (this.seedState.docFreq.get(feat) || 0) +
          (this.userState.docFreq.get(feat) || 0);
        const idf = Math.log((1 + totalDocs) / (1 + df)) + 1.0;

        const seedCount = seedCatMap?.get(feat) || 0;
        const userCount = userCatMap?.get(feat) || 0;
        const count = seedCount + userCount;

        if (userCount > 0) userHits += 1;
        if (count > 0) {
          catHits += 1;
          if (!feat.startsWith("amt:") && !feat.startsWith("cal:") && !feat.startsWith("ch:")) {
            catTextHits += 1;
            if (feat.startsWith("w:") || feat.startsWith("b:")) {
              catWordHits += 1;
            }
          }
        }

        const likelihood = (count + this.alpha) / denom;
        const compCount = Math.max(0, (globalFeatTotals.get(feat) || 0) - count);
        const compLikelihood = (compCount + this.alpha) / compDenom;
        const qWeight = Math.min(2.0, 1 + 0.5 * Math.log(qTf));
        const featBoost = getFeatureBoost(feat);

        const wF = qWeight * idf * featBoost;
        logProb += wF * Math.log(likelihood);
        compLogPenalty += wF * Math.log(compLikelihood);
      }

      const hybridScore = 0.75 * logProb - 0.25 * compLogPenalty + 4.0 * cosineSim;
      logScores.push({
        category: cat,
        logScore: hybridScore,
        hits: catHits,
        textHits: catTextHits,
        wordHits: catWordHits,
        userHits,
        cosineSim,
      });
    }

    const maxLog = Math.max(...logScores.map((s) => s.logScore));
    const exps = logScores.map((s) => ({
      ...s,
      weight: Math.exp(Math.max(-50, s.logScore - maxLog)),
    }));
    const sumExp = exps.reduce((acc, s) => acc + s.weight, 0);
    if (sumExp <= 0) return null;

    const ranked = exps
      .map((s) => ({ ...s, prob: s.weight / sumExp }))
      .sort((a, b) => b.prob - a.prob);

    const best = ranked[0];
    const secondProb = ranked[1]?.prob ?? 0;
    const margin = best.prob - secondProb;
    const rawEntropy = ranked.reduce((acc, r) => (r.prob > 1e-12 ? acc - r.prob * Math.log(r.prob) : acc), 0);
    const normEntropy = ranked.length > 1 ? rawEntropy / Math.log(ranked.length) : 0;

    const hasLongConcatToken = textFeats.some((f) => f.startsWith("w:") && f.length >= 10);

    // Prevent accidental char n-gram collisions on unknown merchants or P2P personal names
    if (
      best.textHits < minMatchedFeatures ||
      (best.wordHits === 0 && (!hasLongConcatToken || best.textHits < 7 || best.cosineSim < 0.12)) ||
      best.prob < minConfidence ||
      margin < minMargin
    ) {
      return null;
    }

    const roundedMargin = Number(margin.toFixed(4));
    const maxCap = best.wordHits === 0 ? 0.76 : 1.0;
    const roundedConf = Number(Math.min(maxCap, best.prob).toFixed(4));
    const roundedEntropy = Number(normEntropy.toFixed(4));
    const needsConfirmation =
      best.wordHits === 0 || roundedConf < 0.78 || roundedMargin < 0.22 || roundedEntropy > 0.65;

    return {
      category: best.category,
      confidence: roundedConf,
      margin: roundedMargin,
      margin_top2: roundedMargin,
      entropy: roundedEntropy,
      needs_user_confirmation: needsConfirmation,
      matchedFeatures: best.hits,
      source: this.hasUserTraining && best.userHits > 0 ? "user_calibrated_ml" : "seed_ml",
    };
  }
}
