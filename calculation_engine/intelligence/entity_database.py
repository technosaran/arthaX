"""
Financial Calculation Engine - Indian Merchant & Entity Database
Curated directory of Indian merchants, Q-commerce, fuel/EV networks, utility boards,
telecom providers, insurers, SaaS platforms, healthcare, beauty, and financial institutions.
"""

import re
from typing import Dict, Any, Optional, List, Tuple


INDIAN_ENTITIES: Dict[str, Dict[str, Any]] = {
    # Food & Dining
    "SWIGGY": {"name": "Swiggy", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["swiggy@icici", "swiggy@kotak", "swiggy@axis", "swiggy@hdfcbank", "swiggyupi@axisbank"]},
    "ZOMATO": {"name": "Zomato", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["zomato@icici", "zomatopay@icici", "zomato@hdfc", "zomato@hdfcbank", "zomato.rzp@icici"]},
    "EATSURE": {"name": "EatSure", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["eatsure@icici"]},
    "EATCLUB": {"name": "EatClub", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["eatclub@icici"]},
    "BOX8": {"name": "BOX8", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "REBEL FOODS": {"name": "Rebel Foods", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "EAZYDINER": {"name": "EazyDiner", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "MAGICPIN": {"name": "magicpin", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["magicpin@icici"]},
    "MCDONALDS": {"name": "McDonald's", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["mcdonalds@icici", "mcd@hdfcbank"]},
    "DOMINOS": {"name": "Domino's Pizza", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["dominos@icici", "jubilant@icici"]},
    "PIZZA HUT": {"name": "Pizza Hut", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "STARBUCKS": {"name": "Starbucks", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["starbucks@icici", "tata.starbucks@axis"]},
    "THIRD WAVE": {"name": "Third Wave Coffee", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["thirdwave@icici"]},
    "BLUE TOKAI": {"name": "Blue Tokai", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "CAFE COFFEE DAY": {"name": "Cafe Coffee Day", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "KFC": {"name": "KFC", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["kfc@icici"]},
    "BURGER KING": {"name": "Burger King", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["burgerking@icici"]},
    "SUBWAY": {"name": "Subway", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "TACO BELL": {"name": "Taco Bell", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "CHAAYOS": {"name": "Chaayos", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "CHAI POINT": {"name": "Chai Point", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "HALDIRAM": {"name": "Haldiram's", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": ["haldiram@icici"]},
    "BIKANERVALA": {"name": "Bikanervala", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "BARBEQUE NATION": {"name": "Barbeque Nation", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "BASKIN ROBBINS": {"name": "Baskin Robbins", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "WOW MOMO": {"name": "Wow! Momo", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "FAASOS": {"name": "Faasos", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "BEHROUZ": {"name": "Behrouz Biryani", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "OVEN STORY": {"name": "Oven Story Pizza", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "THEOBROMA": {"name": "Theobroma", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "KRISPY KREME": {"name": "Krispy Kreme", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "NATURALS ICE CREAM": {"name": "Naturals Ice Cream", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "ADYAR ANANDA BHAVAN": {"name": "Adyar Ananda Bhavan", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "A2B": {"name": "Adyar Ananda Bhavan", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "MURUGAN IDLI": {"name": "Murugan Idli Shop", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "SANGEETHA": {"name": "Sangeetha Veg Restaurant", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},
    "VASANTA BHAVAN": {"name": "Vasanta Bhavan", "category": "Food & Dining", "type": "FOOD_DINING", "vpas": []},

    # Groceries & Quick Commerce
    "BLINKIT": {"name": "Blinkit", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["blinkit@icici", "grofers@icici", "blinkit@hdfcbank"]},
    "ZEPTO": {"name": "Zepto", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["zepto@icici", "zeptopay@icici", "zeptowork@icici"]},
    "INSTAMART": {"name": "Swiggy Instamart", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["instamart@icici"]},
    "BIGBASKET": {"name": "BigBasket", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["bigbasket@icici", "bbdaily@icici", "innovative@icici"]},
    "BBDAILY": {"name": "BB Daily", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["bbdaily@icici"]},
    "DMART": {"name": "DMart", "category": "Groceries", "type": "SHOPPING", "vpas": ["dmart@icici", "avenue@icici"]},
    "D-MART": {"name": "DMart", "category": "Groceries", "type": "SHOPPING", "vpas": ["dmart@icici"]},
    "JIOMART": {"name": "JioMart", "category": "Groceries", "type": "SHOPPING", "vpas": ["jiomart@icici", "jiomart@jio"]},
    "FLIPKART MINUTES": {"name": "Flipkart Minutes", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "RELIANCE FRESH": {"name": "Reliance Fresh", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "RELIANCE SMART": {"name": "Reliance Smart", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "MORE RETAIL": {"name": "More Supermarket", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "STAR BAZAAR": {"name": "Star Bazaar", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "RATNADEEP": {"name": "Ratnadeep Supermarket", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "VIJETHA": {"name": "Vijetha Supermarket", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "SPAR HYPERMARKET": {"name": "Spar Hypermarket", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "MOTHER DAIRY": {"name": "Mother Dairy", "category": "Groceries", "type": "FOOD_DINING", "vpas": []},
    "NANDINI MILK": {"name": "Nandini Dairy", "category": "Groceries", "type": "FOOD_DINING", "vpas": []},
    "AMUL": {"name": "Amul", "category": "Groceries", "type": "FOOD_DINING", "vpas": []},
    "NATURE BASKET": {"name": "Nature's Basket", "category": "Groceries", "type": "FOOD_DINING", "vpas": []},
    "SPENCERS": {"name": "Spencer's Retail", "category": "Groceries", "type": "SHOPPING", "vpas": []},
    "COUNTRY DELIGHT": {"name": "Country Delight", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["countrydelight@icici"]},
    "MILKBASKET": {"name": "Milkbasket", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["milkbasket@icici"]},
    "LICIOUS": {"name": "Licious", "category": "Groceries", "type": "FOOD_DINING", "vpas": ["licious@icici"]},
    "FRESHTOHOME": {"name": "FreshToHome", "category": "Groceries", "type": "FOOD_DINING", "vpas": []},

    # Shopping & E-Commerce
    "AMAZON PAY": {"name": "Amazon", "category": "Shopping", "type": "SHOPPING", "vpas": ["amazon@apl", "amazonpay@icici", "amazon@icici", "amazonindia@apl"]},
    "AMAZON": {"name": "Amazon", "category": "Shopping", "type": "SHOPPING", "vpas": ["amazon@apl", "amazonpay@icici", "amazon@icici"]},
    "FLIPKART": {"name": "Flipkart", "category": "Shopping", "type": "SHOPPING", "vpas": ["flipkart@icici", "flipkartpay@axis", "flipkart@axisbank"]},
    "MYNTRA": {"name": "Myntra", "category": "Shopping", "type": "SHOPPING", "vpas": ["myntra@icici", "myntra@axisbank"]},
    "AJIO": {"name": "Ajio", "category": "Shopping", "type": "SHOPPING", "vpas": ["ajio@icici", "reliance@icici"]},
    "MEESHO": {"name": "Meesho", "category": "Shopping", "type": "SHOPPING", "vpas": ["meesho@icici"]},
    "NYKAA": {"name": "Nykaa", "category": "Beauty & Skincare", "type": "SHOPPING", "vpas": ["nykaa@icici"]},
    "SEPHORA": {"name": "Sephora", "category": "Beauty & Skincare", "type": "SHOPPING", "vpas": []},
    "MAMAEARTH": {"name": "Mamaearth", "category": "Beauty & Skincare", "type": "SHOPPING", "vpas": []},
    "MINIMALIST": {"name": "Minimalist", "category": "Beauty & Skincare", "type": "SHOPPING", "vpas": []},
    "SUGAR COSMETICS": {"name": "SUGAR Cosmetics", "category": "Beauty & Skincare", "type": "SHOPPING", "vpas": []},
    "PURPLLE": {"name": "Purplle", "category": "Beauty & Skincare", "type": "SHOPPING", "vpas": []},
    "TIRABEAUTY": {"name": "Tira Beauty", "category": "Beauty & Skincare", "type": "SHOPPING", "vpas": []},
    "TATA CLIQ": {"name": "Tata CLiQ", "category": "Shopping", "type": "SHOPPING", "vpas": ["tatacliq@icici"]},
    "ZUDIO": {"name": "Zudio", "category": "Shopping", "type": "SHOPPING", "vpas": ["trent@icici"]},
    "WESTSIDE": {"name": "Westside", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "RELIANCE TRENDS": {"name": "Reliance Trends", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "PANTALOONS": {"name": "Pantaloons", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "MAX FASHION": {"name": "Max Fashion", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "SHOPPERS STOP": {"name": "Shoppers Stop", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "UNIQLO": {"name": "Uniqlo", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "ZARA": {"name": "Zara", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "H&M": {"name": "H&M", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "NIKE": {"name": "Nike", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "ADIDAS": {"name": "Adidas", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "PUMA": {"name": "Puma", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "BATA": {"name": "Bata", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "CROMA": {"name": "Croma", "category": "Electronics", "type": "SHOPPING", "vpas": ["croma@icici"]},
    "RELIANCE DIGITAL": {"name": "Reliance Digital", "category": "Electronics", "type": "SHOPPING", "vpas": []},
    "VIJAY SALES": {"name": "Vijay Sales", "category": "Electronics", "type": "SHOPPING", "vpas": []},
    "APPLE STORE": {"name": "Apple Store", "category": "Electronics", "type": "SHOPPING", "vpas": []},
    "IKEA": {"name": "IKEA", "category": "Home & Real Estate", "type": "SHOPPING", "vpas": ["ikea@icici"]},
    "DECATHLON": {"name": "Decathlon", "category": "Sports & Fitness", "type": "SHOPPING", "vpas": ["decathlon@icici"]},
    "LENSKART": {"name": "Lenskart", "category": "Shopping", "type": "SHOPPING", "vpas": ["lenskart@icici"]},
    "PEPPERFRY": {"name": "Pepperfry", "category": "Home & Real Estate", "type": "SHOPPING", "vpas": ["pepperfry@icici"]},
    "URBAN LADDER": {"name": "Urban Ladder", "category": "Home & Real Estate", "type": "SHOPPING", "vpas": []},
    "WAKEFIT": {"name": "Wakefit", "category": "Home & Real Estate", "type": "SHOPPING", "vpas": []},
    "TANISHQ": {"name": "Tanishq", "category": "Shopping", "type": "SHOPPING", "vpas": []},
    "FIRSTCRY": {"name": "FirstCry", "category": "Family & Child Care", "type": "SHOPPING", "vpas": ["firstcry@icici"]},
    "HAMLEYS": {"name": "Hamleys", "category": "Family & Child Care", "type": "SHOPPING", "vpas": []},
    "FERNS N PETALS": {"name": "Ferns N Petals", "category": "Gifts & Celebrations", "type": "SHOPPING", "vpas": []},
    "IGP": {"name": "IGP Gifts", "category": "Gifts & Celebrations", "type": "SHOPPING", "vpas": []},

    # Travel, Commute & Fuel
    "UBER": {"name": "Uber", "category": "Transportation", "type": "TRAVEL", "vpas": ["uber@axisbank", "uber@icici", "uberindia@hdfc"]},
    "OLA": {"name": "Ola Cabs", "category": "Transportation", "type": "TRAVEL", "vpas": ["olacabs@icici", "olamoney@icici"]},
    "RAPIDO": {"name": "Rapido", "category": "Transportation", "type": "TRAVEL", "vpas": ["rapido@icici"]},
    "BLUSMART": {"name": "BluSmart", "category": "Transportation", "type": "TRAVEL", "vpas": ["blusmart@icici", "blusmart@axis"]},
    "NAMMA YATRI": {"name": "Namma Yatri", "category": "Transportation", "type": "TRAVEL", "vpas": ["nammayatri@icici"]},
    "PORTER": {"name": "Porter", "category": "Transportation", "type": "TRAVEL", "vpas": ["porter@icici"]},
    "DMRC": {"name": "Delhi Metro", "category": "Transportation", "type": "TRAVEL", "vpas": []},
    "BMRCL": {"name": "Namma Metro", "category": "Transportation", "type": "TRAVEL", "vpas": []},
    "BMTC": {"name": "BMTC Bus", "category": "Transportation", "type": "TRAVEL", "vpas": []},
    "MAHA METRO": {"name": "Maha Metro", "category": "Transportation", "type": "TRAVEL", "vpas": []},
    "HYDERABAD METRO": {"name": "Hyderabad Metro", "category": "Transportation", "type": "TRAVEL", "vpas": []},
    "CHENNAI METRO": {"name": "Chennai Metro", "category": "Transportation", "type": "TRAVEL", "vpas": []},
    "IRCTC": {"name": "IRCTC", "category": "Travel", "type": "TRAVEL", "vpas": ["irctc@icici", "irctc@sbi", "irctcpay@icici"]},
    "MAKEMYTRIP": {"name": "MakeMyTrip", "category": "Travel", "type": "TRAVEL", "vpas": ["makemytrip@icici", "mmt@icici"]},
    "GOIBIBO": {"name": "Goibibo", "category": "Travel", "type": "TRAVEL", "vpas": ["goibibo@icici"]},
    "CLEARTRIP": {"name": "Cleartrip", "category": "Travel", "type": "TRAVEL", "vpas": ["cleartrip@icici"]},
    "EASEMYTRIP": {"name": "EaseMyTrip", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "YATRA": {"name": "Yatra", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "IXIGO": {"name": "ixigo", "category": "Travel", "type": "TRAVEL", "vpas": ["ixigo@icici"]},
    "INDIGO": {"name": "IndiGo Airlines", "category": "Travel", "type": "TRAVEL", "vpas": ["indigo@icici", "goindigo@icici"]},
    "AIR INDIA": {"name": "Air India", "category": "Travel", "type": "TRAVEL", "vpas": ["airindia@icici"]},
    "VISTARA": {"name": "Vistara", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "SPICEJET": {"name": "SpiceJet", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "AKASA": {"name": "Akasa Air", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "REDBUS": {"name": "RedBus", "category": "Travel", "type": "TRAVEL", "vpas": ["redbus@icici"]},
    "RED BUS": {"name": "RedBus", "category": "Travel", "type": "TRAVEL", "vpas": ["redbus@icici"]},
    "ABHIBUS": {"name": "AbhiBus", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "AIRBNB": {"name": "Airbnb", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "OYO": {"name": "OYO Rooms", "category": "Travel", "type": "TRAVEL", "vpas": ["oyo@icici"]},
    "TREEBO": {"name": "Treebo Hotels", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "MARRIOTT": {"name": "Marriott", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "TAJ HOTELS": {"name": "Taj Hotels", "category": "Travel", "type": "TRAVEL", "vpas": []},
    "FASTAG": {"name": "NETC FASTag", "category": "Transportation", "type": "TRAVEL", "vpas": ["netc.fastag@icici", "fastag@paytm"]},
    "INDIAN OIL": {"name": "IndianOil", "category": "Transportation", "type": "FUEL", "vpas": ["iocl@icici"]},
    "IOCL": {"name": "IndianOil", "category": "Transportation", "type": "FUEL", "vpas": ["iocl@icici"]},
    "BPCL": {"name": "Bharat Petroleum", "category": "Transportation", "type": "FUEL", "vpas": ["bpcl@icici"]},
    "HPCL": {"name": "Hindustan Petroleum", "category": "Transportation", "type": "FUEL", "vpas": ["hpcl@icici"]},
    "SHELL FUEL": {"name": "Shell Fuel", "category": "Transportation", "type": "FUEL", "vpas": ["shell@icici"]},
    "SHELL PETROL": {"name": "Shell Fuel", "category": "Transportation", "type": "FUEL", "vpas": ["shell@icici"]},
    "NAYARA": {"name": "Nayara Energy", "category": "Transportation", "type": "FUEL", "vpas": []},
    "JIO-BP": {"name": "Jio-bp Fuel", "category": "Transportation", "type": "FUEL", "vpas": []},
    "DELHIVERY": {"name": "Delhivery", "category": "Shopping", "type": "MERCHANT_EXPENSE", "vpas": []},
    "BLUEDART": {"name": "Blue Dart", "category": "Shopping", "type": "MERCHANT_EXPENSE", "vpas": []},
    "DTDC": {"name": "DTDC Courier", "category": "Shopping", "type": "MERCHANT_EXPENSE", "vpas": []},

    # Software, SaaS & AI
    "OPENAI": {"name": "OpenAI / ChatGPT", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "CHATGPT": {"name": "OpenAI / ChatGPT", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "GITHUB": {"name": "GitHub", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "CURSOR": {"name": "Cursor AI", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "ANTHROPIC": {"name": "Anthropic Claude", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "CLAUDE": {"name": "Anthropic Claude", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "PERPLEXITY": {"name": "Perplexity AI", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MIDJOURNEY": {"name": "Midjourney", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "VERCEL": {"name": "Vercel", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SUPABASE": {"name": "Supabase", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "CLOUDFLARE": {"name": "Cloudflare", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "DIGITALOCEAN": {"name": "DigitalOcean", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "AWS": {"name": "Amazon Web Services", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "GOOGLE CLOUD": {"name": "Google Cloud", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "GOOGLE WORKSPACE": {"name": "Google Workspace", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "GOOGLE ONE": {"name": "Google One", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MICROSOFT 365": {"name": "Microsoft 365", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "CANVA": {"name": "Canva", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "FIGMA": {"name": "Figma", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "NOTION": {"name": "Notion", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "ADOBE": {"name": "Adobe", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "ZOOM": {"name": "Zoom", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "DROPBOX": {"name": "Dropbox", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "GODADDY": {"name": "GoDaddy", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "NAMECHEAP": {"name": "Namecheap", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "URBAN COMPANY": {"name": "Urban Company", "category": "Home & Personal Care", "type": "MERCHANT_EXPENSE", "vpas": ["urbancompany@icici", "urbanclap@icici"]},
    "WEWORK": {"name": "WeWork", "category": "Office & Coworking", "type": "MERCHANT_EXPENSE", "vpas": []},
    "AWFIS": {"name": "Awfis", "category": "Office & Coworking", "type": "MERCHANT_EXPENSE", "vpas": []},
    "COWRKS": {"name": "CoWrks", "category": "Office & Coworking", "type": "MERCHANT_EXPENSE", "vpas": []},

    # Utilities & Telecom
    "BESCOM": {"name": "BESCOM Electricity", "category": "Utilities", "type": "UTILITIES", "vpas": ["bescom@icici"]},
    "TNEB": {"name": "TANGEDCO / TNEB", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "TANGEDCO": {"name": "TANGEDCO / TNEB", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "TATA POWER": {"name": "Tata Power", "category": "Utilities", "type": "UTILITIES", "vpas": ["tatapower@icici"]},
    "ADANI ELECTRICITY": {"name": "Adani Electricity", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "TORRENT POWER": {"name": "Torrent Power", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "MAHAVITARAN": {"name": "MSEDCL Electricity", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "MSEDCL": {"name": "MSEDCL Electricity", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "BSES": {"name": "BSES Electricity", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "CESC": {"name": "CESC Electricity", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "BWSSB": {"name": "BWSSB Water", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "JIOFIBER": {"name": "JioFiber", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "AIRTEL XSTREAM": {"name": "Airtel Xstream", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "AIRTEL": {"name": "Airtel", "category": "Utilities", "type": "UTILITIES", "vpas": ["airtel@airtel", "airtelbills@icici", "airtelpayments@axl"]},
    "JIO": {"name": "Reliance Jio", "category": "Utilities", "type": "UTILITIES", "vpas": ["jio@icici", "reljio@icici"]},
    "VODAFONE": {"name": "Vi (Vodafone Idea)", "category": "Utilities", "type": "UTILITIES", "vpas": ["vi@icici"]},
    "VI POSTPAID": {"name": "Vi Postpaid", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "BSNL": {"name": "BSNL", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "ADANI GAS": {"name": "Adani Total Gas", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "MAHANAGAR GAS": {"name": "Mahanagar Gas", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "INDRAPRASTHA GAS": {"name": "Indraprastha Gas", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "ACT FIBERNET": {"name": "ACT Fibernet", "category": "Utilities", "type": "UTILITIES", "vpas": ["act@icici"]},
    "HATHWAY": {"name": "Hathway Broadband", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "EXCITEL": {"name": "Excitel Broadband", "category": "Utilities", "type": "UTILITIES", "vpas": []},
    "TATA PLAY": {"name": "Tata Play DTH", "category": "Utilities", "type": "UTILITIES", "vpas": []},

    # Investments, Broking & Insurance
    "ZERODHA COIN": {"name": "Zerodha Coin", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": ["coin@icici"]},
    "ZERODHA": {"name": "Zerodha", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": ["zerodha@icici", "zerodha@hdfc", "zerodha.broking@hdfcbank"]},
    "GROWW": {"name": "Groww", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": ["groww@icici", "groww@axis", "groww@hdfcbank"]},
    "UPSTOX": {"name": "Upstox", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": ["upstox@icici"]},
    "ANGEL ONE": {"name": "Angel One", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": ["angelone@icici"]},
    "DHAN": {"name": "Dhan", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "FYERS": {"name": "Fyers", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "PAYTM MONEY": {"name": "Paytm Money", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "ET MONEY": {"name": "ET Money", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "SMALLCASE": {"name": "smallcase", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "PPFAS": {"name": "PPFAS Mutual Fund", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "ICCL": {"name": "BSE Star MF / ICCL", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": ["iccl@icici", "bsestarmf@icici"]},
    "CAMS": {"name": "CAMS Mutual Fund", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "KFINTECH": {"name": "KFintech Mutual Fund", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "INDMONEY": {"name": "INDmoney", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": ["indmoney@icici"]},
    "KUVERA": {"name": "Kuvera", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "WINT WEALTH": {"name": "Wint Wealth", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "INDIABONDS": {"name": "IndiaBonds", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "SAFEGOLD": {"name": "SafeGold Bullion", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "MMTC-PAMP": {"name": "MMTC-PAMP Bullion", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
    "LIC OF INDIA": {"name": "LIC Insurance", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "HDFC LIFE": {"name": "HDFC Life Insurance", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "HDFC ERGO": {"name": "HDFC ERGO", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "ICICI PRUDENTIAL": {"name": "ICICI Prudential", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "ICICI LOMBARD": {"name": "ICICI Lombard", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "SBI LIFE": {"name": "SBI Life Insurance", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "TATA AIA": {"name": "Tata AIA Life", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "MAX LIFE": {"name": "Axis Max Life", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "STAR HEALTH": {"name": "Star Health Insurance", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "NIVA BUPA": {"name": "Niva Bupa Health", "category": "Insurance", "type": "INSURANCE", "vpas": []},
    "POLICYBAZAAR": {"name": "Policybazaar", "category": "Insurance", "type": "INSURANCE", "vpas": ["policybazaar@icici"]},
    "ACKO": {"name": "Acko Insurance", "category": "Insurance", "type": "INSURANCE", "vpas": ["acko@icici"]},
    "DIGIT INSURANCE": {"name": "Go Digit Insurance", "category": "Insurance", "type": "INSURANCE", "vpas": []},

    # Credit Card & Bill Payments
    "CRED": {"name": "CRED", "category": "Credit Card Payment", "type": "CREDIT_CARD_PAYMENT", "vpas": ["cred@axisbank", "cred@icici", "cred.club@axisbank"]},
    "CHEQ": {"name": "CheQ", "category": "Credit Card Payment", "type": "CREDIT_CARD_PAYMENT", "vpas": []},

    # Entertainment & Subscriptions
    "NETFLIX": {"name": "Netflix", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": ["netflix@icici"]},
    "SPOTIFY": {"name": "Spotify", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": ["spotify@icici"]},
    "HOTSTAR": {"name": "Disney+ Hotstar", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": ["hotstar@icici"]},
    "JIOHOTSTAR": {"name": "JioHotstar", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SONYLIV": {"name": "SonyLIV", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": []},
    "ZEE5": {"name": "ZEE5", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": []},
    "PRIME VIDEO": {"name": "Amazon Prime", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": []},
    "BOOKMYSHOW": {"name": "BookMyShow", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": ["bms@icici", "bookmyshow@icici"]},
    "PVR": {"name": "PVR Cinemas", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": ["pvr@icici"]},
    "INOX": {"name": "INOX Leisure", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": ["inox@icici"]},
    "YOUTUBE": {"name": "YouTube Premium", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": ["google@icici"]},
    "STEAM": {"name": "Steam Games", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": []},
    "PLAYSTATION": {"name": "PlayStation", "category": "Entertainment", "type": "MERCHANT_EXPENSE", "vpas": []},
    "AUDIBLE": {"name": "Audible", "category": "Books & Courses", "type": "MERCHANT_EXPENSE", "vpas": []},
    "APPLE SERVICES": {"name": "Apple Services", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": ["apple@icici"]},
    "APPLE.COM": {"name": "Apple Services", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},
    "GOOGLE PLAY": {"name": "Google Play", "category": "Software & Services", "type": "MERCHANT_EXPENSE", "vpas": []},

    # Housing & Rent
    "NOBROKER": {"name": "NoBroker", "category": "Rent & Housing", "type": "RENT", "vpas": ["nobroker@icici"]},
    "MYGATE": {"name": "MyGate Maintenance", "category": "Rent & Housing", "type": "RENT", "vpas": ["mygate@icici"]},
    "APNACOMPLEX": {"name": "ApnaComplex", "category": "Rent & Housing", "type": "RENT", "vpas": []},

    # Health, Fitness & Pet Care
    "CULT.FIT": {"name": "Cult.fit", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": ["curefit@icici"]},
    "CUREFIT": {"name": "Cult.fit", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": ["curefit@icici"]},
    "HEALTHIFYME": {"name": "HealthifyMe", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "APOLLO": {"name": "Apollo Pharmacy", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": ["apollo@icici"]},
    "1MG": {"name": "Tata 1mg", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": ["1mg@icici"]},
    "PHARMEASY": {"name": "PharmEasy", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": ["pharmeasy@icici"]},
    "NETMEDS": {"name": "Netmeds", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": ["netmeds@icici"]},
    "TRUEMEDS": {"name": "Truemeds", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MEDPLUS": {"name": "MedPlus", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "PRACTO": {"name": "Practo", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "THYROCARE": {"name": "Thyrocare", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "DR LAL PATHLABS": {"name": "Dr Lal PathLabs", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "METROPOLIS": {"name": "Metropolis Healthcare", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "FORTIS": {"name": "Fortis Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MANIPAL HOSPITAL": {"name": "Manipal Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MEDANTA": {"name": "Medanta Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "CMC VELLORE": {"name": "CMC Vellore", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SRI SAKTHI AMMA": {"name": "Sri Sakthi Amma Health", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SRI SAKTH": {"name": "Sri Sakthi Amma Health", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "NARAYANI HOSPITAL": {"name": "Sri Narayani Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "NARAYANA HEALTH": {"name": "Narayana Health", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "KAUVERY HOSPITAL": {"name": "Kauvery Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MIOT": {"name": "MIOT International", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SIMS HOSPITAL": {"name": "SIMS Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MGM HEALTHCARE": {"name": "MGM Healthcare", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "YASHODA HOSPITAL": {"name": "Yashoda Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MAX HEALTHCARE": {"name": "Max Healthcare", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "MAX HOSPITAL": {"name": "Max Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "CLOUDNINE": {"name": "Cloudnine Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "RAINBOW HOSPITAL": {"name": "Rainbow Children's Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SANKARA NETHRALAYA": {"name": "Sankara Nethralaya", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "ARAVIND EYE": {"name": "Aravind Eye Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "DR AGARWALS": {"name": "Dr Agarwal's Eye Hospital", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "WELLNESS FOREVER": {"name": "Wellness Forever", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "HEALTHIANS": {"name": "Healthians", "category": "Healthcare & Fitness", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SUPERTAILS": {"name": "Supertails", "category": "Pet Care & Vet", "type": "MERCHANT_EXPENSE", "vpas": []},
    "HEADS UP FOR TAILS": {"name": "Heads Up For Tails", "category": "Pet Care & Vet", "type": "MERCHANT_EXPENSE", "vpas": []},

    # Education & Learning
    "UDEMY": {"name": "Udemy", "category": "Education", "type": "MERCHANT_EXPENSE", "vpas": []},
    "COURSERA": {"name": "Coursera", "category": "Education", "type": "MERCHANT_EXPENSE", "vpas": []},
    "UNACADEMY": {"name": "Unacademy", "category": "Education", "type": "MERCHANT_EXPENSE", "vpas": []},
    "PHYSICS WALLAH": {"name": "Physics Wallah", "category": "Education", "type": "MERCHANT_EXPENSE", "vpas": []},
    "SCALER": {"name": "Scaler", "category": "Education", "type": "MERCHANT_EXPENSE", "vpas": []},
    "UPGRAD": {"name": "upGrad", "category": "Education", "type": "MERCHANT_EXPENSE", "vpas": []},
    "DUOLINGO": {"name": "Duolingo", "category": "Education", "type": "MERCHANT_EXPENSE", "vpas": []},

    # Taxes & Government
    "CBDT": {"name": "Income Tax Department", "category": "Taxes", "type": "TAX_PAYMENT", "vpas": []},
    "CHALLAN 280": {"name": "Income Tax Challan", "category": "Taxes", "type": "TAX_PAYMENT", "vpas": []},
    "TIN NSDL": {"name": "Income Tax / TIN NSDL", "category": "Taxes", "type": "TAX_PAYMENT", "vpas": []},
    "GST": {"name": "GST Payment", "category": "Taxes", "type": "TAX_PAYMENT", "vpas": []},
    "EPFO": {"name": "Employees Provident Fund", "category": "Investments", "type": "INVESTMENT_PURCHASE", "vpas": []},
}

# Payment aggregators/gateways are kept separate so they NEVER shadow an underlying merchant
# in composite narrations like "RAZORPAY*SWIGGY", "PAYU*AIRTEL", or "PHONEPE*BESCOM".
PAYMENT_GATEWAY_ENTITIES: Dict[str, Dict[str, Any]] = {
    "BILLDESK": {"name": "BillDesk", "category": "Utilities", "type": "MERCHANT_EXPENSE", "vpas": ["billdesk@icici"]},
    "RAZORPAY": {"name": "Razorpay", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": ["razorpay@icici", "rzp@icici"]},
    "PAYTM": {"name": "Paytm", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": ["paytm@paytm"]},
    "PHONEPE": {"name": "PhonePe", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": ["phonepe@ybl", "phonepe@axl"]},
    "GPAY": {"name": "Google Pay", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": ["gpay@okaxis", "gpay@okhdfcbank"]},
    "PAYU": {"name": "PayU", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": ["payu@icici", "payu@hdfcbank"]},
    "CASHFREE": {"name": "Cashfree", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": ["cashfree@icici"]},
    "CCAVENUE": {"name": "CCAvenue", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": []},
    "JUSPAY": {"name": "Juspay", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": []},
    "BHARATPE": {"name": "BharatPe", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": []},
    "PINELABS": {"name": "Pine Labs", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": []},
    "INSTAMOJO": {"name": "Instamojo", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": []},
    "STRIPE": {"name": "Stripe", "category": "Payment Gateway", "type": "MERCHANT_EXPENSE", "vpas": []},
}

# Single-pass longest-first compiled alternation regexes for O(n) merchant resolution
_SORTED_MERCHANT_KEYS = sorted(INDIAN_ENTITIES.keys(), key=len, reverse=True)
_MERCHANT_COMBINED_RE = re.compile(
    r"(?<![A-Z0-9])(" + "|".join(re.escape(k) for k in _SORTED_MERCHANT_KEYS) + r")(?![A-Z0-9])"
)

_SORTED_GATEWAY_KEYS = sorted(PAYMENT_GATEWAY_ENTITIES.keys(), key=len, reverse=True)
_GATEWAY_COMBINED_RE = re.compile(
    r"(?<![A-Z0-9])(" + "|".join(re.escape(k) for k in _SORTED_GATEWAY_KEYS) + r")(?![A-Z0-9])"
)

_VPA_LOOKUP: Dict[str, Dict[str, Any]] = {}
for _entity in INDIAN_ENTITIES.values():
    for _vpa in _entity.get("vpas", []):
        _VPA_LOOKUP[_vpa.lower().strip()] = _entity

_GATEWAY_VPA_LOOKUP: Dict[str, Dict[str, Any]] = {}
for _entity in PAYMENT_GATEWAY_ENTITIES.values():
    for _vpa in _entity.get("vpas", []):
        _GATEWAY_VPA_LOOKUP[_vpa.lower().strip()] = _entity

_MERCHANT_CANONICAL_PREFIXES: List[Tuple[str, Dict[str, Any]]] = [
    (re.sub(r"[^a-z0-9]", "", entity["name"].lower()), entity)
    for entity in INDIAN_ENTITIES.values()
    if len(re.sub(r"[^a-z0-9]", "", entity["name"].lower())) >= 4
]

_MERCHANT_QR_VPA_RE = re.compile(
    r"(?:^|\b)(?:paytmqr[0-9a-z]*|paytm-\d+|bharatpe[0-9a-z.]*|vyapar[0-9a-z.]*|q\d{5,}|pe\d+|pos\.[0-9a-z]+|"
    r"gpay-\d+|ezetap[0-9a-z.]*|pinelabs[0-9a-z.]*|rzp[0-9a-z.]*|cashfree[0-9a-z.]*|"
    r"[a-z0-9._-]*(?:shop|store|mart|traders|enterprise|enterprises|pharma|medical|kirana|bakery|hotel|cafe|motors|fuels|jewellers|retail|merchant|ventures)[a-z0-9._-]*)@"
    r"|@(?:okbizaxis|okbizicici|okbizhdfcbank|okbizsbi|ptyes|ptaxis|pthdfc|ptsbi|yespay|fbpe|bp\w*)"
    r"|\.merchant@",
    re.IGNORECASE,
)


def is_merchant_qr_vpa(vpa: Optional[str]) -> bool:
    """Returns True when a UPI VPA follows Indian P2M QR/aggregator handle patterns."""
    if not vpa:
        return False
    return bool(_MERCHANT_QR_VPA_RE.search(vpa.strip()))


def lookup_merchant_by_name(text: str) -> Optional[Dict[str, Any]]:
    """
    Finds best-matching merchant definition in narration using a single-pass
    longest-key-first regex, ensuring payment gateways never shadow real merchants.
    """
    if not text:
        return None
    upper = text.upper()

    # Check longest non-gateway match across the entire narration
    matches = _MERCHANT_COMBINED_RE.findall(upper)
    if matches:
        best_key = max(matches, key=len)
        return INDIAN_ENTITIES.get(best_key)

    gw_matches = _GATEWAY_COMBINED_RE.findall(upper)
    if gw_matches:
        best_gw = max(gw_matches, key=len)
        return PAYMENT_GATEWAY_ENTITIES.get(best_gw)

    return None


def lookup_merchant_by_vpa(vpa: str) -> Optional[Dict[str, Any]]:
    """Finds merchant by exact UPI VPA handle or normalized VPA prefix."""
    if not vpa:
        return None
    clean_vpa = vpa.lower().strip()
    if clean_vpa in _VPA_LOOKUP:
        return _VPA_LOOKUP[clean_vpa]

    prefix = clean_vpa.split("@")[0]
    prefix_clean = re.sub(r"[^a-z0-9]", "", prefix)
    for canonical, entity in _MERCHANT_CANONICAL_PREFIXES:
        if prefix_clean == canonical or prefix_clean.startswith(canonical):
            return entity

    if clean_vpa in _GATEWAY_VPA_LOOKUP:
        return _GATEWAY_VPA_LOOKUP[clean_vpa]

    return None
