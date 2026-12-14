/**
 * Universal Entity, Brand, Company & Merchant Domain Resolver
 * Supports major employers, IT firms, startups, tech giants, food delivery, shopping, and utilities.
 */

const COMMON_ENTITIES: Record<string, string> = {
  // --- Indian IT, Corporates, Stocks & Employers ---
  tcs: "tcs.com",
  "tata consultancy": "tcs.com",
  "tata consultancy services": "tcs.com",
  infosys: "infosys.com",
  infy: "infosys.com",
  wipro: "wipro.com",
  hcl: "hcltech.com",
  hcltech: "hcltech.com",
  "hcl tech": "hcltech.com",
  "hcl technologies": "hcltech.com",
  "tech mahindra": "techmahindra.com",
  techm: "techmahindra.com",
  mahindra: "mahindra.com",
  "mahindra & mahindra": "mahindra.com",
  tata: "tata.com",
  "tata sons": "tata.com",
  "tata motors": "tatamotors.com",
  tatamotors: "tatamotors.com",
  "tata steel": "tatasteel.com",
  tatasteel: "tatasteel.com",
  "tata power": "tatapower.com",
  tatapower: "tatapower.com",
  reliance: "ril.com",
  jio: "jio.com",
  jiofin: "jio.com",
  "jio financial": "jio.com",
  "reliance jio": "jio.com",
  adani: "adani.com",
  adanient: "adani.com",
  adaniports: "adaniports.com",
  adanigreen: "adanigreenenergy.com",
  "l&t": "larsentoubro.com",
  "larsen & toubro": "larsentoubro.com",
  larsen: "larsentoubro.com",
  bhartiartl: "airtel.in",
  "bharti airtel": "airtel.in",
  bajaj: "bajajfinserv.in",
  bajfinance: "bajajfinserv.in",
  bajajfinsv: "bajajfinserv.in",
  "bajaj finance": "bajajfinserv.in",
  "bajaj finserv": "bajajfinserv.in",
  maruti: "marutisuzuki.com",
  "maruti suzuki": "marutisuzuki.com",
  asianpaint: "asianpaints.com",
  "asian paints": "asianpaints.com",
  sunpharma: "sunpharma.com",
  "sun pharma": "sunpharma.com",
  titan: "titan.co.in",
  "titan company": "titan.co.in",
  nestleind: "nestle.in",
  "nestle india": "nestle.in",
  hindunilvr: "hul.co.in",
  "hindustan unilever": "hul.co.in",
  itc: "itcportal.com",
  ultratech: "ultratechcement.com",
  ultracemco: "ultratechcement.com",
  jswsteel: "jsw.in",
  "jsw steel": "jsw.in",
  coalindia: "coalindia.in",
  "coal india": "coalindia.in",
  ongc: "ongcindia.com",
  ntpc: "ntpc.co.in",
  powergrid: "powergrid.in",
  drreddy: "drreddys.com",
  "dr reddy": "drreddys.com",
  cipla: "cipla.com",
  divislab: "divislabs.com",
  hal: "hal-india.co.in",
  "hindustan aeronautics": "hal-india.co.in",
  bel: "bel-india.in",
  "bharat electronics": "bel-india.in",
  irfc: "irfc.co.in",
  rvnl: "rvnl.org",
  suzlon: "suzlon.com",
  dmart: "dmartindia.com",
  "avenue supermarts": "dmartindia.com",
  trent: "trentlimited.com",
  pidilite: "pidilite.com",
  pidilitind: "pidilite.com",
  polycab: "polycab.com",
  dixon: "dixoninfo.com",
  persistent: "persistent.com",
  coforge: "coforge.com",
  ltim: "ltimindtree.com",
  ltimindtree: "ltimindtree.com",
  eternal: "zomato.com",
  cognizant: "cognizant.com",
  capgemini: "capgemini.com",
  accenture: "accenture.com",
  deloitte: "deloitte.com",
  pwc: "pwc.com",
  "price waterhouse": "pwc.com",
  ey: "ey.com",
  "ernst & young": "ey.com",
  kpmg: "kpmg.com",
  ibm: "ibm.com",
  zoho: "zoho.com",
  freshworks: "freshworks.com",
  postman: "postman.com",
  razorpay: "razorpay.com",
  phonepe: "phonepe.com",
  paytm: "paytm.com",
  cred: "cred.club",
  zerodha: "zerodha.com",
  indiabonds: "indiabonds.com",
  "india bonds": "indiabonds.com",
  goldenpi: "goldenpi.com",
  "golden pi": "goldenpi.com",
  wintwealth: "wintwealth.com",
  "wint wealth": "wintwealth.com",
  groww: "groww.in",
  flipkart: "flipkart.com",
  swiggy: "swiggy.com",
  zomato: "zomato.com",
  blinkit: "blinkit.com",
  zepto: "zeptonow.com",
  meesho: "meesho.com",
  nykaa: "nykaa.com",
  ola: "olacabs.com",
  "ola cabs": "olacabs.com",
  rapido: "rapido.bike",
  lenskart: "lenskart.com",
  "urban company": "urbancompany.com",
  urbancompany: "urbancompany.com",
  "cult.fit": "cult.fit",
  cultfit: "cult.fit",
  byjus: "byjus.com",
  "byju's": "byjus.com",
  unacademy: "unacademy.com",
  upgrad: "upgrad.com",
  ge: "ge.com",
  siemens: "siemens.com",
  bosch: "bosch.com",

  // --- Global Tech, FAANG & Software ---
  google: "google.com",
  alphabet: "google.com",
  microsoft: "microsoft.com",
  apple: "apple.com",
  amazon: "amazon.com",
  meta: "meta.com",
  facebook: "meta.com",
  netflix: "netflix.com",
  adobe: "adobe.com",
  oracle: "oracle.com",
  salesforce: "salesforce.com",
  cisco: "cisco.com",
  intel: "intel.com",
  nvidia: "nvidia.com",
  amd: "amd.com",
  uber: "uber.com",
  airbnb: "airbnb.com",
  twitter: "x.com",
  "x.com": "x.com",
  linkedin: "linkedin.com",
  spotify: "spotify.com",
  stripe: "stripe.com",
  paypal: "paypal.com",
  github: "github.com",
  gitlab: "gitlab.com",
  atlassian: "atlassian.com",
  jira: "atlassian.com",
  slack: "slack.com",
  figma: "figma.com",
  notion: "notion.so",
  canva: "canva.com",
  zoom: "zoom.us",
  dropbox: "dropbox.com",
  shopify: "shopify.com",
  openai: "openai.com",
  chatgpt: "openai.com",
  anthropic: "anthropic.com",
  claude: "anthropic.com",
  datadog: "datadoghq.com",
  snowflake: "snowflake.com",
  cloudflare: "cloudflare.com",
  vercel: "vercel.com",
  supabase: "supabase.com",
  aws: "aws.amazon.com",

  // --- Food, Grocery & Dining ---
  instamart: "swiggy.com",
  bigbasket: "bigbasket.com",
  "bb daily": "bigbasket.com",
  "bb now": "bigbasket.com",
  dunzo: "dunzo.com",
  mcdonalds: "mcdonalds.com",
  "mcdonald's": "mcdonalds.com",
  mcd: "mcdonalds.com",
  dominos: "dominos.co.in",
  "domino's": "dominos.co.in",
  starbucks: "starbucks.in",
  kfc: "kfc.com",
  "burger king": "burgerking.in",
  burgerking: "burgerking.in",
  "pizza hut": "pizzahut.co.in",
  subway: "subway.com",
  "chai point": "chaipoint.com",
  chaayos: "chaayos.com",
  haldirams: "haldirams.com",
  "haldiram's": "haldirams.com",
  barbeque: "barbequenation.com",
  "barbeque nation": "barbequenation.com",

  // --- Shopping, Lifestyle & Retail ---
  myntra: "myntra.com",
  ajio: "ajio.com",
  zara: "zara.com",
  "h&m": "hm.com",
  hm: "hm.com",
  nike: "nike.com",
  adidas: "adidas.com",
  puma: "puma.com",
  decathlon: "decathlon.in",
  croma: "croma.com",
  "reliance digital": "reliancedigital.in",
  ikea: "ikea.com",
  "tata cliq": "tatacliq.com",
  cliq: "tatacliq.com",
  westside: "mywestside.com",
  pantaloons: "pantaloons.com",
  shopperstop: "shoppersstop.com",
  "shoppers stop": "shoppersstop.com",

  // --- Utilities, Telecom & Subscriptions ---
  airtel: "airtel.in",
  "vi recharge": "myvi.in",
  "vi postpaid": "myvi.in",
  "vi prepaid": "myvi.in",
  vodafone: "myvi.in",
  "tata play": "tataplay.com",
  "tata sky": "tataplay.com",
  hotstar: "hotstar.com",
  "disney hotstar": "hotstar.com",
  youtube: "youtube.com",
  "prime video": "primevideo.com",
  "amazon prime": "amazon.in",
  "apple music": "apple.com",
  bookmyshow: "bookmyshow.com",
  pvr: "pvrcinemas.com",
  inox: "inoxmovies.com",
  bescom: "bescom.karnataka.gov.in",
  "act fibernet": "actcorp.in",
  actcorp: "actcorp.in",
  hathway: "hathway.com",

  // --- Travel, Fuel & Commute ---
  irctc: "irctc.co.in",
  indigo: "goindigo.in",
  "air india": "airindia.com",
  airindia: "airindia.com",
  vistara: "airvistara.com",
  makemytrip: "makemytrip.com",
  mmt: "makemytrip.com",
  goibibo: "goibibo.com",
  yatra: "yatra.com",
  shell: "shell.com",
  hpcl: "hindustanpetroleum.com",
  bpcl: "bharatpetroleum.in",
  iocl: "iocl.com",
  "indian oil": "iocl.com",

  // --- Health & Fitness ---
  apollo: "apollopharmacy.in",
  "apollo pharmacy": "apollopharmacy.in",
  "1mg": "1mg.com",
  "tata 1mg": "1mg.com",
  pharmeasy: "pharmeasy.in",
  medplus: "medplusmart.com",
  practo: "practo.com",

  // --- Banks & Cards (also common for salary/deposits & bank equities) ---
  hdfc: "hdfcbank.com",
  hdfcbank: "hdfcbank.com",
  sbi: "sbi.co.in",
  sbin: "sbi.co.in",
  "state bank": "sbi.co.in",
  "state bank of india": "sbi.co.in",
  icici: "icicibank.com",
  icicibank: "icicibank.com",
  axis: "axisbank.com",
  axisbank: "axisbank.com",
  kotak: "kotak.com",
  kotakbank: "kotak.com",
  baroda: "bankofbaroda.in",
  "bank of baroda": "bankofbaroda.in",
  bankbaroda: "bankofbaroda.in",
  bob: "bankofbaroda.in",
  pnb: "pnbindia.in",
  "punjab national bank": "pnbindia.in",
  canara: "canarabank.com",
  "canara bank": "canarabank.com",
  canbk: "canarabank.com",
  "union bank": "unionbankofindia.co.in",
  unionbank: "unionbankofindia.co.in",
  idfc: "idfcfirstbank.com",
  idfcfirstb: "idfcfirstbank.com",
  "idfc first": "idfcfirstbank.com",
  indusind: "indusind.com",
  indusindbk: "indusind.com",
  "yes bank": "yesbank.in",
  yesbank: "yesbank.in",
  rbl: "rblbank.com",
  rblbank: "rblbank.com",
  "federal bank": "federalbank.co.in",
  federalbnk: "federalbank.co.in",
};

// Sort entries by key length descending so longer matching phrases take precedence
const SORTED_ENTITIES = Object.entries(COMMON_ENTITIES).sort(
  (a, b) => b[0].length - a[0].length
);

export function getEntityDomain(inputName: string): string | null {
  if (!inputName || !inputName.trim()) return null;
  const clean = inputName.trim().toLowerCase();

  // Exact matches for short single-token names (prevents "X-Ray" -> x.com or "Income Tax Act" -> actcorp.in)
  if (clean === "x") return "x.com";
  if (clean === "act") return "actcorp.in";
  if (clean === "vi") return "myvi.in";
  if (clean === "bb") return "bigbasket.com";
  if (clean === "union") return "unionbankofindia.co.in";

  // If input already contains a domain (e.g. google.com or tcs.com)
  if (/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(clean)) {
    return clean.replace(/^https?:\/\//, "").replace(/\/.*$/, "");
  }

  // Check direct and word boundary dictionary match (prevents false matches like "credit card" -> "cred")
  for (const [key, domain] of SORTED_ENTITIES) {
    const escapedKey = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`(^|\\s|[^a-z0-9])${escapedKey}($|\\s|[^a-z0-9])`, "i");
    if (clean === key || regex.test(clean)) {
      return domain;
    }
  }

  // Strictly DO NOT guess random .com domains from title tokens!
  // Returning null allows getEntityVisual to show the accurate category icon (Utensils, Car, Fuel, etc.)
  return null;
}

export function getEntityVectorLogo(domain: string): string {
  return `https://unavatar.io/${encodeURIComponent(domain)}?fallback=false`;
}

export function getEntityLogoDev(domain: string, size: number = 100): string | null {
  const token = process.env.NEXT_PUBLIC_LOGOS_DEV_API_KEY?.trim();
  if (!token) {
    return null;
  }
  const params = new URLSearchParams();
  params.set("token", token);
  params.set("size", String(Math.max(size * 3, 200)));
  params.set("format", "png");
  params.set("retina", "true");
  return `https://img.logo.dev/${encodeURIComponent(domain)}?${params.toString()}`;
}

export function getEntityGoogleFavicon(domain: string, size: number = 128): string {
  return `https://t3.gstatic.com/faviconV2?client=SOCIAL&type=FAVICON&fallback_opts=TYPE,SIZE,URL&url=https://${encodeURIComponent(domain)}&size=${size}`;
}
