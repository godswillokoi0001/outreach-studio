/**
 * Universal send-timing engine.
 *
 * Pure, deterministic and dependency-free: it turns a prospect's location,
 * phone and website into an IANA timezone, classifies the audience into a
 * real-world working rhythm, and evaluates whether *now* is a good moment to
 * land in that inbox. Nothing here calls a model, a network or Date.now() on
 * its own, so every rule is testable.
 *
 * Priority for a prospect's timezone (never invented):
 *   1. city / state / country in lead.location
 *   2. US/CA phone area code
 *   3. website ccTLD
 *   4. campaign target location
 * A prospect whose timezone cannot be resolved is reported as unknown, and the
 * UI falls back to the user's own clock instead of guessing.
 */

export type AudienceScheduleKey =
  | "church_ministry"
  | "local_service_clinic"
  | "hospitality_retail"
  | "b2b_professional"
  | "nonprofit_education"
  | "general";

export type SendTimingStatus = "optimal" | "fair" | "avoid";

export interface TimingWindow {
  /** 0 = Sunday … 6 = Saturday. */
  days: number[];
  /** Minutes after local midnight. */
  startMin: number;
  endMin: number;
}

export interface AudienceProfile {
  key: AudienceScheduleKey;
  label: string;
  /** Days the audience is never at their desk. */
  avoidDays: number[];
  windows: TimingWindow[];
  /** One plain-English sentence about why a moment is bad. */
  note: string;
}

export interface LeadLike {
  /** Prospect id, when the caller has one (used to split a real batch). */
  id?: string;
  location?: string | null;
  phone?: string | null;
  website?: string | null;
  industry?: string | null;
  business?: string | null;
  email?: string | null;
  email_norm?: string | null;
}

export interface CampaignLike {
  name?: string | null;
  instruction?: string | null;
  location?: string | null;
  config?: {
    target_industry?: string | null;
    target_location?: string | null;
    location?: string | null;
    audience_schedule?: AudienceScheduleKey | string | null;
  } | null;
}

export interface ResolvedTimeZone {
  timeZone: string;
  source:
    | "location_city"
    | "location_state"
    | "location_country"
    | "phone_area_code"
    | "website_tld"
    | "campaign_location";
  /** How precise the match is, so the UI never overstates its confidence. */
  precision: "city" | "region" | "country";
}

/* ------------------------------------------------------------------ */
/* Audience rhythms                                                    */
/* ------------------------------------------------------------------ */

const TUE_THU = [2, 3, 4];

export const AUDIENCE_PROFILES: Record<AudienceScheduleKey, AudienceProfile> = {
  church_ministry: {
    key: "church_ministry",
    label: "Church & ministry",
    avoidDays: [0, 1],
    windows: [
      { days: TUE_THU, startMin: 9 * 60, endMin: 11 * 60 + 30 },
      { days: [5], startMin: 9 * 60, endMin: 11 * 60 },
    ],
    note: "Sundays are worship and Mondays are usually the staff day off, so mid-morning Tuesday to Thursday is where this lands well.",
  },
  local_service_clinic: {
    key: "local_service_clinic",
    label: "Clinics & local services",
    avoidDays: [0, 6],
    windows: [
      { days: TUE_THU, startMin: 7 * 60 + 30, endMin: 9 * 60 + 30 },
      { days: TUE_THU, startMin: 16 * 60, endMin: 17 * 60 + 30 },
    ],
    note: "Their day is one long queue of appointments and jobs, so the calm edges — before opening or after the last slot — get read.",
  },
  hospitality_retail: {
    key: "hospitality_retail",
    label: "Hospitality & retail",
    avoidDays: [0, 6],
    windows: [
      { days: TUE_THU, startMin: 8 * 60 + 30, endMin: 10 * 60 + 30 },
      { days: TUE_THU, startMin: 14 * 60, endMin: 16 * 60 },
    ],
    note: "Lunch and dinner service swallow the middle of their day, so the quiet hour before service is the one that gets answered.",
  },
  b2b_professional: {
    key: "b2b_professional",
    label: "B2B & professional services",
    avoidDays: [0, 6],
    windows: [
      { days: TUE_THU, startMin: 8 * 60 + 30, endMin: 11 * 60 },
      { days: TUE_THU, startMin: 13 * 60 + 30, endMin: 15 * 60 + 30 },
    ],
    note: "Monday mornings and Friday afternoons are planning and wrapping up, not reading unfamiliar email.",
  },
  nonprofit_education: {
    key: "nonprofit_education",
    label: "Nonprofit & education",
    avoidDays: [0, 6],
    windows: [{ days: TUE_THU, startMin: 9 * 60, endMin: 11 * 60 + 30 }],
    note: "Their mornings are meetings and classes, so mid-morning Tuesday to Thursday is the settled pocket.",
  },
  general: {
    key: "general",
    label: "General business",
    avoidDays: [0, 6],
    windows: [{ days: TUE_THU, startMin: 9 * 60, endMin: 11 * 60 + 30 }],
    note: "Mid-morning Tuesday to Thursday is the safest bet for a first cold email.",
  },
};

export const AUDIENCE_SCHEDULE_KEYS: AudienceScheduleKey[] = [
  "church_ministry",
  "local_service_clinic",
  "hospitality_retail",
  "b2b_professional",
  "nonprofit_education",
  "general",
];

interface KeywordRule {
  key: AudienceScheduleKey;
  words: string[];
}

/** Ordered: the first rule that matches wins, so church beats "school". */
const AUDIENCE_RULES: KeywordRule[] = [
  {
    key: "church_ministry",
    words: [
      "church", "ministry", "ministries", "pastor", "parish", "congregation", "baptist",
      "catholic", "methodist", "presbyterian", "pentecostal", "evangelical", "diocese",
      "mosque", "masjid", "imam", "synagogue", "rabbi", "temple", "chapel", "faith",
    ],
  },
  {
    key: "nonprofit_education",
    words: [
      "nonprofit", "non-profit", "charity", "foundation", "ngo", "school", "academy",
      "college", "university", "institute", "education", "learning", "tutoring",
      "kindergarten", "daycare", "church school",
    ],
  },
  {
    key: "local_service_clinic",
    words: [
      "dental", "dentist", "orthodont", "clinic", "medical", "doctor", "physician",
      "chiroprac", "physio", "therapy", "therapist", "veterinar", "pharmacy", "optic",
      "plumb", "hvac", "heating", "roof", "contractor", "construction", "electric",
      "landscap", "lawn", "clean", "handyman", "pest", "lock", "garage", "salon",
      "barber", "spa", "massage", "tattoo", "auto repair", "mechanic", "locksmith",
    ],
  },
  {
    key: "hospitality_retail",
    words: [
      "restaurant", "cafe", "coffee", "bakery", "bistro", "bar", "pub", "brewery",
      "winery", "catering", "food", "pizza", "hotel", "motel", "hostel", "resort",
      "gym", "fitness", "yoga", "studio", "retail", "shop", "store", "boutique",
      "florist", "grocery", "market", "beverage", "juice",
    ],
  },
  {
    key: "b2b_professional",
    words: [
      "agency", "saas", "software", "platform", "technology", "tech", "consult",
      "advisory", "accounting", "bookkeep", "law", "legal", "attorney", "finance",
      "financial", "insurance", "bank", "capital", "investment", "real estate",
      "realty", "property", "architect", "engineering", "marketing", "media",
      "recruit", "logistics", "manufactur", "wholesale", "b2b",
    ],
  },
];

function matchesAny(haystack: string, words: string[]): boolean {
  return words.some((word) => {
    if (word.includes(" ") || word.includes("-")) return haystack.includes(word);
    return new RegExp(`\\b${word}\\b`).test(haystack);
  });
}

function campaignScheduleOverride(campaign?: CampaignLike | null): AudienceScheduleKey | null {
  const raw = campaign?.config?.audience_schedule;
  if (!raw) return null;
  const key = String(raw).trim().toLowerCase().replace(/[\s-]+/g, "_");
  return (AUDIENCE_SCHEDULE_KEYS as string[]).includes(key) ? (key as AudienceScheduleKey) : null;
}

/**
 * Which working rhythm does this prospect follow? A campaign-level override
 * always wins; otherwise the industry, business name and email domain decide.
 */
export function classifyAudienceSchedule(
  lead?: LeadLike | null,
  campaign?: CampaignLike | null,
): AudienceProfile {
  const override = campaignScheduleOverride(campaign);
  if (override) return AUDIENCE_PROFILES[override];

  const haystack = [
    lead?.industry,
    lead?.business,
    lead?.email_norm ?? lead?.email,
    campaign?.config?.target_industry,
    campaign?.instruction,
  ]
    .filter(Boolean)
    .join(" ")
    .toLowerCase();

  if (haystack.trim()) {
    for (const rule of AUDIENCE_RULES) {
      if (matchesAny(haystack, rule.words)) return AUDIENCE_PROFILES[rule.key];
    }
  }
  return AUDIENCE_PROFILES.general;
}

/* ------------------------------------------------------------------ */
/* Timezone tables                                                     */
/* ------------------------------------------------------------------ */

const US_STATE_TIME_ZONES: Record<string, string> = {
  alabama: "America/Chicago", al: "America/Chicago",
  alaska: "America/Anchorage", ak: "America/Anchorage",
  arizona: "America/Phoenix", az: "America/Phoenix",
  arkansas: "America/Chicago", ar: "America/Chicago",
  california: "America/Los_Angeles", ca: "America/Los_Angeles",
  colorado: "America/Denver", co: "America/Denver",
  connecticut: "America/New_York", ct: "America/New_York",
  delaware: "America/New_York", de: "America/New_York",
  "district of columbia": "America/New_York", dc: "America/New_York",
  florida: "America/New_York", fl: "America/New_York",
  georgia: "America/New_York", ga: "America/New_York",
  hawaii: "Pacific/Honolulu", hi: "Pacific/Honolulu",
  idaho: "America/Boise", id: "America/Boise",
  illinois: "America/Chicago", il: "America/Chicago",
  indiana: "America/Indiana/Indianapolis", in: "America/Indiana/Indianapolis",
  iowa: "America/Chicago", ia: "America/Chicago",
  kansas: "America/Chicago", ks: "America/Chicago",
  kentucky: "America/New_York", ky: "America/New_York",
  louisiana: "America/Chicago", la: "America/Chicago",
  maine: "America/New_York", me: "America/New_York",
  maryland: "America/New_York", md: "America/New_York",
  massachusetts: "America/New_York", ma: "America/New_York",
  michigan: "America/Detroit", mi: "America/Detroit",
  minnesota: "America/Chicago", mn: "America/Chicago",
  mississippi: "America/Chicago", ms: "America/Chicago",
  missouri: "America/Chicago", mo: "America/Chicago",
  montana: "America/Denver", mt: "America/Denver",
  nebraska: "America/Chicago", ne: "America/Chicago",
  nevada: "America/Los_Angeles", nv: "America/Los_Angeles",
  "new hampshire": "America/New_York", nh: "America/New_York",
  "new jersey": "America/New_York", nj: "America/New_York",
  "new mexico": "America/Denver", nm: "America/Denver",
  "new york": "America/New_York", ny: "America/New_York",
  "north carolina": "America/New_York", nc: "America/New_York",
  "north dakota": "America/Chicago", nd: "America/Chicago",
  ohio: "America/New_York", oh: "America/New_York",
  oklahoma: "America/Chicago", ok: "America/Chicago",
  oregon: "America/Los_Angeles", or: "America/Los_Angeles",
  pennsylvania: "America/New_York", pa: "America/New_York",
  "rhode island": "America/New_York", ri: "America/New_York",
  "south carolina": "America/New_York", sc: "America/New_York",
  "south dakota": "America/Chicago", sd: "America/Chicago",
  tennessee: "America/Chicago", tn: "America/Chicago",
  texas: "America/Chicago", tx: "America/Chicago",
  utah: "America/Denver", ut: "America/Denver",
  vermont: "America/New_York", vt: "America/New_York",
  virginia: "America/New_York", va: "America/New_York",
  washington: "America/Los_Angeles", wa: "America/Los_Angeles",
  "west virginia": "America/New_York", wv: "America/New_York",
  wisconsin: "America/Chicago", wi: "America/Chicago",
  wyoming: "America/Denver", wy: "America/Denver",
  "puerto rico": "America/Puerto_Rico", pr: "America/Puerto_Rico",
};

const CA_PROVINCE_TIME_ZONES: Record<string, string> = {
  alberta: "America/Edmonton", ab: "America/Edmonton",
  "british columbia": "America/Vancouver", bc: "America/Vancouver",
  manitoba: "America/Winnipeg", mb: "America/Winnipeg",
  "new brunswick": "America/Moncton", nb: "America/Moncton",
  "newfoundland and labrador": "America/St_Johns", nl: "America/St_Johns",
  "nova scotia": "America/Halifax", ns: "America/Halifax",
  ontario: "America/Toronto", on: "America/Toronto",
  "prince edward island": "America/Halifax", pe: "America/Halifax",
  quebec: "America/Toronto", qc: "America/Toronto",
  saskatchewan: "America/Regina", sk: "America/Regina",
  yukon: "America/Whitehorse", yt: "America/Whitehorse",
};

const AU_STATE_TIME_ZONES: Record<string, string> = {
  "new south wales": "Australia/Sydney", nsw: "Australia/Sydney",
  victoria: "Australia/Melbourne", vic: "Australia/Melbourne",
  queensland: "Australia/Brisbane", qld: "Australia/Brisbane",
  "western australia": "Australia/Perth", wa: "Australia/Perth",
  "south australia": "Australia/Adelaide", sa: "Australia/Adelaide",
  tasmania: "Australia/Hobart", tas: "Australia/Hobart",
  "northern territory": "Australia/Darwin", nt: "Australia/Darwin",
  "australian capital territory": "Australia/Sydney", act: "Australia/Sydney",
};

const CITY_TIME_ZONES: Record<string, string> = {
  // United States
  "new york": "America/New_York", brooklyn: "America/New_York", manhattan: "America/New_York",
  queens: "America/New_York", boston: "America/New_York", cambridge: "America/New_York",
  philadelphia: "America/New_York", pittsburgh: "America/New_York", baltimore: "America/New_York",
  washington: "America/New_York", "washington dc": "America/New_York", richmond: "America/New_York",
  raleigh: "America/New_York", charlotte: "America/New_York", atlanta: "America/New_York",
  savannah: "America/New_York", charleston: "America/New_York", jacksonville: "America/New_York",
  orlando: "America/New_York", tampa: "America/New_York", miami: "America/New_York",
  "fort lauderdale": "America/New_York", tallahassee: "America/New_York",
  buffalo: "America/New_York", rochester: "America/New_York", syracuse: "America/New_York",
  hartford: "America/New_York", providence: "America/New_York", columbus: "America/New_York",
  cleveland: "America/New_York", cincinnati: "America/New_York", louisville: "America/New_York",
  detroit: "America/Detroit", "grand rapids": "America/Detroit", "ann arbor": "America/Detroit",
  chicago: "America/Chicago", milwaukee: "America/Chicago", madison: "America/Chicago",
  minneapolis: "America/Chicago", "st paul": "America/Chicago", "saint paul": "America/Chicago",
  "des moines": "America/Chicago", omaha: "America/Chicago", "kansas city": "America/Chicago",
  wichita: "America/Chicago", "st louis": "America/Chicago", "saint louis": "America/Chicago",
  "oklahoma city": "America/Chicago", tulsa: "America/Chicago", "little rock": "America/Chicago",
  "new orleans": "America/Chicago", "baton rouge": "America/Chicago", memphis: "America/Chicago",
  nashville: "America/Chicago", knoxville: "America/Chicago", birmingham: "America/Chicago",
  huntsville: "America/Chicago", jackson: "America/Chicago", dallas: "America/Chicago",
  houston: "America/Chicago", austin: "America/Chicago", "san antonio": "America/Chicago",
  "fort worth": "America/Chicago", "el paso": "America/Denver", lubbock: "America/Chicago",
  "sioux falls": "America/Chicago", fargo: "America/Chicago", bismarck: "America/Chicago",
  "colorado springs": "America/Denver", denver: "America/Denver", boulder: "America/Denver",
  albuquerque: "America/Denver", "salt lake city": "America/Denver", "billings": "America/Denver",
  phoenix: "America/Phoenix", tucson: "America/Phoenix", "las vegas": "America/Los_Angeles",
  "los angeles": "America/Los_Angeles", "san diego": "America/Los_Angeles",
  "san francisco": "America/Los_Angeles", "san jose": "America/Los_Angeles",
  oakland: "America/Los_Angeles", sacramento: "America/Los_Angeles",
  fresno: "America/Los_Angeles", seattle: "America/Los_Angeles", tacoma: "America/Los_Angeles",
  portland: "America/Los_Angeles", eugene: "America/Los_Angeles", boise: "America/Boise",
  honolulu: "Pacific/Honolulu", anchorage: "America/Anchorage",
  // Canada
  toronto: "America/Toronto", ottawa: "America/Toronto", montreal: "America/Toronto",
  "quebec city": "America/Toronto", mississauga: "America/Toronto", hamilton: "America/Toronto",
  winnipeg: "America/Winnipeg", calgary: "America/Edmonton", edmonton: "America/Edmonton",
  vancouver: "America/Vancouver", victoria: "America/Vancouver", surrey: "America/Vancouver",
  halifax: "America/Halifax", "st johns": "America/St_Johns", regina: "America/Regina",
  saskatoon: "America/Regina",
  // United Kingdom & Ireland
  london: "Europe/London", manchester: "Europe/London",
  // Birmingham and Cambridge are also US cities, so the bare names stay US and
  // a country-qualified location resolves to the UK.
  "birmingham uk": "Europe/London", "birmingham england": "Europe/London",
  "birmingham united kingdom": "Europe/London",
  "cambridge uk": "Europe/London", "cambridge england": "Europe/London",
  "cambridge united kingdom": "Europe/London",
  leeds: "Europe/London", liverpool: "Europe/London", bristol: "Europe/London",
  sheffield: "Europe/London", nottingham: "Europe/London", newcastle: "Europe/London",
  southampton: "Europe/London", brighton: "Europe/London", oxford: "Europe/London",
  reading: "Europe/London", edinburgh: "Europe/London",
  glasgow: "Europe/London", aberdeen: "Europe/London", cardiff: "Europe/London",
  swansea: "Europe/London", belfast: "Europe/London", derry: "Europe/London",
  dublin: "Europe/Dublin", cork: "Europe/Dublin", galway: "Europe/Dublin",
  limerick: "Europe/Dublin",
  // Europe
  paris: "Europe/Paris", lyon: "Europe/Paris", marseille: "Europe/Paris",
  toulouse: "Europe/Paris", nice: "Europe/Paris", berlin: "Europe/Berlin",
  munich: "Europe/Berlin", hamburg: "Europe/Berlin", frankfurt: "Europe/Berlin",
  cologne: "Europe/Berlin", stuttgart: "Europe/Berlin", dusseldorf: "Europe/Berlin",
  madrid: "Europe/Madrid", barcelona: "Europe/Madrid", valencia: "Europe/Madrid",
  seville: "Europe/Madrid", rome: "Europe/Rome", milan: "Europe/Rome",
  naples: "Europe/Rome", turin: "Europe/Rome", amsterdam: "Europe/Amsterdam",
  rotterdam: "Europe/Amsterdam", brussels: "Europe/Brussels", antwerp: "Europe/Brussels",
  zurich: "Europe/Zurich", geneva: "Europe/Zurich", vienna: "Europe/Vienna",
  stockholm: "Europe/Stockholm", oslo: "Europe/Oslo", copenhagen: "Europe/Copenhagen",
  helsinki: "Europe/Helsinki", warsaw: "Europe/Warsaw", prague: "Europe/Prague",
  lisbon: "Europe/Lisbon", porto: "Europe/Lisbon", athens: "Europe/Athens",
  istanbul: "Europe/Istanbul", moscow: "Europe/Moscow", kyiv: "Europe/Kyiv",
  // Africa
  lagos: "Africa/Lagos", abuja: "Africa/Lagos", ibadan: "Africa/Lagos",
  "port harcourt": "Africa/Lagos", kano: "Africa/Lagos", enugu: "Africa/Lagos",
  "benin city": "Africa/Lagos", kaduna: "Africa/Lagos", uyo: "Africa/Lagos",
  owerri: "Africa/Lagos", akure: "Africa/Lagos", jos: "Africa/Lagos",
  ilorin: "Africa/Lagos", abeokuta: "Africa/Lagos", asaba: "Africa/Lagos",
  accra: "Africa/Accra", kumasi: "Africa/Accra", nairobi: "Africa/Nairobi",
  mombasa: "Africa/Nairobi", johannesburg: "Africa/Johannesburg",
  "cape town": "Africa/Johannesburg", durban: "Africa/Johannesburg",
  pretoria: "Africa/Johannesburg", cairo: "Africa/Cairo", casablanca: "Africa/Casablanca",
  "addis ababa": "Africa/Addis_Ababa", kampala: "Africa/Kampala", darwin_ng: "Africa/Lagos",
  // Australia & New Zealand
  sydney: "Australia/Sydney", canberra: "Australia/Sydney", newcastle_au: "Australia/Sydney",
  melbourne: "Australia/Melbourne", brisbane: "Australia/Brisbane",
  "gold coast": "Australia/Brisbane", perth: "Australia/Perth", adelaide: "Australia/Adelaide",
  hobart: "Australia/Hobart", darwin: "Australia/Darwin", auckland: "Pacific/Auckland",
  wellington: "Pacific/Auckland", christchurch: "Pacific/Auckland",
  // Asia & Middle East
  singapore: "Asia/Singapore", "hong kong": "Asia/Hong_Kong", tokyo: "Asia/Tokyo",
  osaka: "Asia/Tokyo", seoul: "Asia/Seoul", taipei: "Asia/Taipei", beijing: "Asia/Shanghai",
  shanghai: "Asia/Shanghai", shenzhen: "Asia/Shanghai", guangzhou: "Asia/Shanghai",
  mumbai: "Asia/Kolkata", delhi: "Asia/Kolkata", "new delhi": "Asia/Kolkata",
  bangalore: "Asia/Kolkata", bengaluru: "Asia/Kolkata", hyderabad: "Asia/Kolkata",
  chennai: "Asia/Kolkata", pune: "Asia/Kolkata", kolkata: "Asia/Kolkata",
  karachi: "Asia/Karachi", lahore: "Asia/Karachi", islamabad: "Asia/Karachi",
  dhaka: "Asia/Dhaka", bangkok: "Asia/Bangkok", "kuala lumpur": "Asia/Kuala_Lumpur",
  jakarta: "Asia/Jakarta", manila: "Asia/Manila", dubai: "Asia/Dubai",
  "abu dhabi": "Asia/Dubai", sharjah: "Asia/Dubai", doha: "Asia/Qatar",
  riyadh: "Asia/Riyadh", jeddah: "Asia/Riyadh", "tel aviv": "Asia/Jerusalem",
  // Latin America
  "mexico city": "America/Mexico_City", guadalajara: "America/Mexico_City",
  monterrey: "America/Mexico_City", "sao paulo": "America/Sao_Paulo",
  "rio de janeiro": "America/Sao_Paulo", "buenos aires": "America/Argentina/Buenos_Aires",
  bogota: "America/Bogota", lima: "America/Lima", santiago: "America/Santiago",
};

const COUNTRY_TIME_ZONES: Record<string, string> = {
  "united states": "America/New_York", "united states of america": "America/New_York",
  usa: "America/New_York", us: "America/New_York", america: "America/New_York",
  canada: "America/Toronto", ca: "America/Toronto",
  "united kingdom": "Europe/London", uk: "Europe/London", gb: "Europe/London",
  "great britain": "Europe/London", england: "Europe/London", scotland: "Europe/London",
  wales: "Europe/London", "northern ireland": "Europe/London",
  ireland: "Europe/Dublin", france: "Europe/Paris", germany: "Europe/Berlin",
  deutschland: "Europe/Berlin", spain: "Europe/Madrid", espana: "Europe/Madrid",
  italy: "Europe/Rome", netherlands: "Europe/Amsterdam", holland: "Europe/Amsterdam",
  belgium: "Europe/Brussels", switzerland: "Europe/Zurich", austria: "Europe/Vienna",
  sweden: "Europe/Stockholm", norway: "Europe/Oslo", denmark: "Europe/Copenhagen",
  finland: "Europe/Helsinki", poland: "Europe/Warsaw", portugal: "Europe/Lisbon",
  greece: "Europe/Athens", turkey: "Europe/Istanbul", russia: "Europe/Moscow",
  nigeria: "Africa/Lagos", ghana: "Africa/Accra", kenya: "Africa/Nairobi",
  "south africa": "Africa/Johannesburg", egypt: "Africa/Cairo", morocco: "Africa/Casablanca",
  ethiopia: "Africa/Addis_Ababa", uganda: "Africa/Kampala", tanzania: "Africa/Dar_es_Salaam",
  australia: "Australia/Sydney", "new zealand": "Pacific/Auckland", nz: "Pacific/Auckland",
  singapore_sg: "Asia/Singapore", "hong kong sar": "Asia/Hong_Kong", japan: "Asia/Tokyo",
  "south korea": "Asia/Seoul", korea: "Asia/Seoul", taiwan: "Asia/Taipei",
  china: "Asia/Shanghai", india: "Asia/Kolkata", pakistan: "Asia/Karachi",
  bangladesh: "Asia/Dhaka", thailand: "Asia/Bangkok", malaysia: "Asia/Kuala_Lumpur",
  indonesia: "Asia/Jakarta", philippines: "Asia/Manila", "united arab emirates": "Asia/Dubai",
  uae: "Asia/Dubai", qatar: "Asia/Qatar", "saudi arabia": "Asia/Riyadh",
  israel: "Asia/Jerusalem", mexico: "America/Mexico_City", brazil: "America/Sao_Paulo",
  argentina: "America/Argentina/Buenos_Aires", colombia: "America/Bogota",
  peru: "America/Lima", chile: "America/Santiago",
};

/** NANP area codes → timezone. Split-state codes are mapped precisely. */
const PHONE_AREA_TIME_ZONES: Record<string, string> = {
  "201": "America/New_York", "202": "America/New_York", "203": "America/New_York",
  "205": "America/Chicago", "206": "America/Los_Angeles", "207": "America/New_York",
  "208": "America/Boise", "209": "America/Los_Angeles", "210": "America/Chicago",
  "212": "America/New_York", "213": "America/Los_Angeles", "214": "America/Chicago",
  "215": "America/New_York", "216": "America/New_York", "217": "America/Chicago",
  "219": "America/Chicago", "224": "America/Chicago", "225": "America/Chicago",
  "228": "America/Chicago", "229": "America/New_York", "231": "America/New_York",
  "234": "America/New_York", "239": "America/New_York", "240": "America/New_York",
  "248": "America/Detroit", "251": "America/Chicago", "253": "America/Los_Angeles",
  "254": "America/Chicago", "256": "America/Chicago", "260": "America/New_York",
  "262": "America/Chicago", "267": "America/New_York", "269": "America/Detroit",
  "270": "America/Chicago", "276": "America/New_York", "281": "America/Chicago",
  "301": "America/New_York", "302": "America/New_York", "303": "America/Denver",
  "304": "America/New_York", "305": "America/New_York", "307": "America/Denver",
  "309": "America/Chicago", "310": "America/Los_Angeles", "312": "America/Chicago",
  "313": "America/Detroit", "314": "America/Chicago", "315": "America/New_York",
  "316": "America/Chicago", "317": "America/Indiana/Indianapolis",
  "318": "America/Chicago", "319": "America/Chicago", "320": "America/Chicago",
  "321": "America/New_York", "323": "America/Los_Angeles", "325": "America/Chicago",
  "330": "America/New_York", "334": "America/Chicago", "336": "America/New_York",
  "337": "America/Chicago", "339": "America/New_York", "346": "America/Chicago",
  "347": "America/New_York", "352": "America/New_York", "360": "America/Los_Angeles",
  "361": "America/Chicago", "386": "America/New_York", "401": "America/New_York",
  "402": "America/Chicago", "404": "America/New_York", "405": "America/Chicago",
  "406": "America/Denver", "407": "America/New_York", "408": "America/Los_Angeles",
  "409": "America/Chicago", "410": "America/New_York", "412": "America/New_York",
  "413": "America/New_York", "414": "America/Chicago", "415": "America/Los_Angeles",
  "417": "America/Chicago", "419": "America/New_York", "424": "America/Los_Angeles",
  "425": "America/Los_Angeles", "430": "America/Chicago", "432": "America/Chicago",
  "434": "America/New_York", "435": "America/Denver", "440": "America/New_York",
  "443": "America/New_York", "469": "America/Chicago", "478": "America/New_York",
  "479": "America/Chicago", "480": "America/Phoenix", "484": "America/New_York",
  "501": "America/Chicago", "502": "America/New_York", "503": "America/Los_Angeles",
  "504": "America/Chicago", "505": "America/Denver", "507": "America/Chicago",
  "508": "America/New_York", "509": "America/Los_Angeles", "510": "America/Los_Angeles",
  "512": "America/Chicago", "513": "America/New_York", "515": "America/Chicago",
  "516": "America/New_York", "517": "America/Detroit", "518": "America/New_York",
  "520": "America/Phoenix", "530": "America/Los_Angeles", "540": "America/New_York",
  "541": "America/Los_Angeles", "551": "America/New_York", "559": "America/Los_Angeles",
  "561": "America/New_York", "562": "America/Los_Angeles", "563": "America/Chicago",
  "567": "America/New_York", "570": "America/New_York", "571": "America/New_York",
  "573": "America/Chicago", "574": "America/Indiana/Indianapolis", "580": "America/Chicago",
  "585": "America/New_York", "586": "America/Detroit", "601": "America/Chicago",
  "602": "America/Phoenix", "603": "America/New_York", "605": "America/Chicago",
  "606": "America/New_York", "607": "America/New_York", "608": "America/Chicago",
  "609": "America/New_York", "610": "America/New_York", "612": "America/Chicago",
  "614": "America/New_York", "615": "America/Chicago", "616": "America/Detroit",
  "617": "America/New_York", "618": "America/Chicago", "619": "America/Los_Angeles",
  "623": "America/Phoenix", "626": "America/Los_Angeles", "628": "America/Los_Angeles",
  "630": "America/Chicago", "631": "America/New_York", "636": "America/Chicago",
  "641": "America/Chicago", "646": "America/New_York", "650": "America/Los_Angeles",
  "651": "America/Chicago", "657": "America/Los_Angeles", "660": "America/Chicago",
  "661": "America/Los_Angeles", "662": "America/Chicago", "678": "America/New_York",
  "682": "America/Chicago", "701": "America/Chicago", "702": "America/Los_Angeles",
  "703": "America/New_York", "704": "America/New_York", "706": "America/New_York",
  "707": "America/Los_Angeles", "708": "America/Chicago", "712": "America/Chicago",
  "713": "America/Chicago", "714": "America/Los_Angeles", "715": "America/Chicago",
  "716": "America/New_York", "717": "America/New_York", "718": "America/New_York",
  "719": "America/Denver", "720": "America/Denver", "724": "America/New_York",
  "727": "America/New_York", "731": "America/Chicago", "732": "America/New_York",
  "734": "America/Detroit", "737": "America/Chicago", "740": "America/New_York",
  "747": "America/Los_Angeles", "754": "America/New_York", "757": "America/New_York",
  "760": "America/Los_Angeles", "763": "America/Chicago", "765": "America/Indiana/Indianapolis",
  "769": "America/Chicago", "770": "America/New_York", "772": "America/New_York",
  "773": "America/Chicago", "774": "America/New_York", "775": "America/Los_Angeles",
  "781": "America/New_York", "785": "America/Chicago", "786": "America/New_York",
  "801": "America/Denver", "802": "America/New_York", "803": "America/New_York",
  "804": "America/New_York", "805": "America/Los_Angeles", "806": "America/Chicago",
  "808": "Pacific/Honolulu", "810": "America/Detroit", "812": "America/Indiana/Indianapolis",
  "813": "America/New_York", "814": "America/New_York", "815": "America/Chicago",
  "816": "America/Chicago", "817": "America/Chicago", "818": "America/Los_Angeles",
  "828": "America/New_York", "830": "America/Chicago", "831": "America/Los_Angeles",
  "832": "America/Chicago", "843": "America/New_York", "845": "America/New_York",
  "847": "America/Chicago", "850": "America/Chicago", "856": "America/New_York",
  "857": "America/New_York", "858": "America/Los_Angeles", "859": "America/New_York",
  "860": "America/New_York", "862": "America/New_York", "863": "America/New_York",
  "864": "America/New_York", "865": "America/New_York", "870": "America/Chicago",
  "872": "America/Chicago", "878": "America/New_York", "901": "America/Chicago",
  "903": "America/Chicago", "904": "America/New_York", "906": "America/Detroit",
  "907": "America/Anchorage", "908": "America/New_York", "909": "America/Los_Angeles",
  "910": "America/New_York", "912": "America/New_York", "913": "America/Chicago",
  "914": "America/New_York", "915": "America/Denver", "916": "America/Los_Angeles",
  "917": "America/New_York", "918": "America/Chicago", "919": "America/New_York",
  "920": "America/Chicago", "925": "America/Los_Angeles", "928": "America/Phoenix",
  "929": "America/New_York", "930": "America/Chicago", "931": "America/Chicago",
  "936": "America/Chicago", "937": "America/New_York", "940": "America/Chicago",
  "941": "America/New_York", "947": "America/Detroit", "949": "America/Los_Angeles",
  "951": "America/Los_Angeles", "952": "America/Chicago", "954": "America/New_York",
  "956": "America/Chicago", "970": "America/Denver", "971": "America/Los_Angeles",
  "972": "America/Chicago", "978": "America/New_York", "979": "America/Chicago",
  "980": "America/New_York", "984": "America/New_York", "985": "America/Chicago",
  // Canada
  "403": "America/Edmonton", "416": "America/Toronto", "418": "America/Toronto",
  "431": "America/Winnipeg", "438": "America/Toronto", "450": "America/Toronto",
  "506": "America/Moncton", "514": "America/Toronto", "519": "America/Toronto",
  "579": "America/Toronto", "581": "America/Toronto", "587": "America/Edmonton",
  "604": "America/Vancouver", "613": "America/Toronto", "639": "America/Regina",
  "647": "America/Toronto", "705": "America/Toronto", "709": "America/St_Johns",
  "778": "America/Vancouver", "780": "America/Edmonton", "782": "America/Halifax",
  "819": "America/Toronto", "867": "America/Whitehorse", "873": "America/Toronto",
  "902": "America/Halifax", "905": "America/Toronto",
};

const TLD_TIME_ZONES: Record<string, string> = {
  "co.uk": "Europe/London", uk: "Europe/London",
  "org.uk": "Europe/London", "com.au": "Australia/Sydney", "net.au": "Australia/Sydney",
  au: "Australia/Sydney", "co.nz": "Pacific/Auckland", nz: "Pacific/Auckland",
  ca: "America/Toronto", de: "Europe/Berlin", fr: "Europe/Paris", es: "Europe/Madrid",
  it: "Europe/Rome", nl: "Europe/Amsterdam", ie: "Europe/Dublin", be: "Europe/Brussels",
  ch: "Europe/Zurich", at: "Europe/Vienna", se: "Europe/Stockholm", no: "Europe/Oslo",
  dk: "Europe/Copenhagen", fi: "Europe/Helsinki", pl: "Europe/Warsaw", pt: "Europe/Lisbon",
  gr: "Europe/Athens", tr: "Europe/Istanbul", ru: "Europe/Moscow", ng: "Africa/Lagos",
  gh: "Africa/Accra", ke: "Africa/Nairobi", "co.za": "Africa/Johannesburg",
  za: "Africa/Johannesburg", eg: "Africa/Cairo", "com.ng": "Africa/Lagos",
  "com.br": "America/Sao_Paulo", br: "America/Sao_Paulo", mx: "America/Mexico_City",
  "com.mx": "America/Mexico_City", ar: "America/Argentina/Buenos_Aires",
  "com.ar": "America/Argentina/Buenos_Aires", co: "America/Bogota", "com.co": "America/Bogota",
  in: "Asia/Kolkata", "co.in": "Asia/Kolkata", sg: "Asia/Singapore",
  "com.sg": "Asia/Singapore", hk: "Asia/Hong_Kong", jp: "Asia/Tokyo", kr: "Asia/Seoul",
  cn: "Asia/Shanghai", ae: "Asia/Dubai", qa: "Asia/Qatar", sa: "Asia/Riyadh",
  il: "Asia/Jerusalem", my: "Asia/Kuala_Lumpur", id: "Asia/Jakarta",
  ph: "Asia/Manila", th: "Asia/Bangkok", pk: "Asia/Karachi", bd: "Asia/Dhaka",
};

function normalizeToken(value: string): string {
  return value
    .toLowerCase()
    .replace(/[._]/g, " ")
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function lookupLocation(rawLocation: string): ResolvedTimeZone | null {
  const raw = normalizeToken(rawLocation);
  if (!raw) return null;

  // Full string first ("san francisco bay area" still matches its city).
  if (CITY_TIME_ZONES[raw]) {
    return { timeZone: CITY_TIME_ZONES[raw], source: "location_city", precision: "city" };
  }

  const segments = raw.split(/\s*[,/|;]\s*|\s{2,}/).filter(Boolean);
  for (const segment of segments) {
    const cleaned = segment.replace(/\b\d{4,6}\b/g, "").trim();
    if (!cleaned) continue;
    if (CITY_TIME_ZONES[cleaned]) {
      return { timeZone: CITY_TIME_ZONES[cleaned], source: "location_city", precision: "city" };
    }
    if (US_STATE_TIME_ZONES[cleaned]) {
      return { timeZone: US_STATE_TIME_ZONES[cleaned], source: "location_state", precision: "region" };
    }
    if (CA_PROVINCE_TIME_ZONES[cleaned]) {
      return { timeZone: CA_PROVINCE_TIME_ZONES[cleaned], source: "location_state", precision: "region" };
    }
    if (AU_STATE_TIME_ZONES[cleaned]) {
      return { timeZone: AU_STATE_TIME_ZONES[cleaned], source: "location_state", precision: "region" };
    }
    if (COUNTRY_TIME_ZONES[cleaned]) {
      return { timeZone: COUNTRY_TIME_ZONES[cleaned], source: "location_country", precision: "country" };
    }
  }

  // "Austin TX" and "Austin, Texas 78701" without reliable separators.
  const tokens = raw.split(" ").filter(Boolean);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const token = tokens[i];
    const city = tokens.slice(0, i + 1).join(" ");
    if (CITY_TIME_ZONES[city]) {
      return { timeZone: CITY_TIME_ZONES[city], source: "location_city", precision: "city" };
    }
    if (US_STATE_TIME_ZONES[token]) {
      return { timeZone: US_STATE_TIME_ZONES[token], source: "location_state", precision: "region" };
    }
    if (COUNTRY_TIME_ZONES[token]) {
      return { timeZone: COUNTRY_TIME_ZONES[token], source: "location_country", precision: "country" };
    }
  }
  return null;
}

function lookupPhone(rawPhone: string): ResolvedTimeZone | null {
  const digits = rawPhone.replace(/[^\d+]/g, "");
  if (!digits) return null;

  // International dialling prefixes we can resolve without guessing.
  const intl: { prefix: string; timeZone: string }[] = [
    { prefix: "+44", timeZone: "Europe/London" },
    { prefix: "+353", timeZone: "Europe/Dublin" },
    { prefix: "+234", timeZone: "Africa/Lagos" },
    { prefix: "+233", timeZone: "Africa/Accra" },
    { prefix: "+254", timeZone: "Africa/Nairobi" },
    { prefix: "+27", timeZone: "Africa/Johannesburg" },
    { prefix: "+61", timeZone: "Australia/Sydney" },
    { prefix: "+64", timeZone: "Pacific/Auckland" },
    { prefix: "+49", timeZone: "Europe/Berlin" },
    { prefix: "+33", timeZone: "Europe/Paris" },
    { prefix: "+34", timeZone: "Europe/Madrid" },
    { prefix: "+39", timeZone: "Europe/Rome" },
    { prefix: "+31", timeZone: "Europe/Amsterdam" },
    { prefix: "+91", timeZone: "Asia/Kolkata" },
    { prefix: "+65", timeZone: "Asia/Singapore" },
    { prefix: "+971", timeZone: "Asia/Dubai" },
    { prefix: "+81", timeZone: "Asia/Tokyo" },
    { prefix: "+55", timeZone: "America/Sao_Paulo" },
    { prefix: "+52", timeZone: "America/Mexico_City" },
  ];
  for (const entry of intl) {
    if (digits.startsWith(entry.prefix)) {
      return { timeZone: entry.timeZone, source: "phone_area_code", precision: "country" };
    }
  }

  let area: string | null = null;
  if (digits.startsWith("+1") && digits.length >= 5) area = digits.slice(2, 5);
  else if (digits.startsWith("1") && digits.length >= 11) area = digits.slice(1, 4);
  else if (digits.length === 10) area = digits.slice(0, 3);
  if (area && PHONE_AREA_TIME_ZONES[area]) {
    return { timeZone: PHONE_AREA_TIME_ZONES[area], source: "phone_area_code", precision: "region" };
  }
  return null;
}

function lookupWebsite(rawWebsite: string): ResolvedTimeZone | null {
  const host = rawWebsite
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .split(/[/?#]/)[0];
  if (!host.includes(".")) return null;
  const parts = host.split(".");
  for (let i = 0; i < parts.length - 1; i++) {
    const suffix = parts.slice(i).join(".");
    if (TLD_TIME_ZONES[suffix]) {
      return { timeZone: TLD_TIME_ZONES[suffix], source: "website_tld", precision: "country" };
    }
  }
  return null;
}

/**
 * The prospect's timezone with its provenance, or null when nothing in the
 * record pins it down (we never invent one).
 */
export function resolveLeadTimezoneDetail(
  lead?: LeadLike | null,
  campaign?: CampaignLike | null,
): ResolvedTimeZone | null {
  const fromLocation = lead?.location ? lookupLocation(lead.location) : null;
  if (fromLocation) return fromLocation;

  const fromPhone = lead?.phone ? lookupPhone(lead.phone) : null;
  if (fromPhone) return fromPhone;

  const fromWebsite = lead?.website ? lookupWebsite(lead.website) : null;
  if (fromWebsite) return fromWebsite;

  const campaignLocation = campaign?.config?.target_location ?? campaign?.config?.location ?? campaign?.location;
  if (campaignLocation) {
    const fromCampaign = lookupLocation(campaignLocation);
    if (fromCampaign) return { ...fromCampaign, source: "campaign_location" };
  }
  return null;
}

/** Convenience: just the IANA string, or null when unknown. */
export function resolveLeadTimezone(
  lead?: LeadLike | null,
  campaign?: CampaignLike | null,
): string | null {
  return resolveLeadTimezoneDetail(lead, campaign)?.timeZone ?? null;
}

/* ------------------------------------------------------------------ */
/* Timezone math (Intl only, no dependencies)                          */
/* ------------------------------------------------------------------ */

const WEEKDAY_INDEX: Record<string, number> = {
  Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6,
};

export interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
  weekday: number;
}

/** Validate an IANA zone before it reaches Intl, which throws on bad ones. */
export function isValidTimeZone(timeZone?: string | null): boolean {
  if (!timeZone) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone }).format(new Date(0));
    return true;
  } catch {
    return false;
  }
}

export function zonedParts(date: Date, timeZone: string): ZonedParts {
  const zone = isValidTimeZone(timeZone) ? timeZone : "UTC";
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  }).formatToParts(date);
  const pick = (type: string): string => parts.find((part) => part.type === type)?.value ?? "0";
  const hour = Number(pick("hour")) % 24;
  return {
    year: Number(pick("year")),
    month: Number(pick("month")),
    day: Number(pick("day")),
    hour,
    minute: Number(pick("minute")),
    second: Number(pick("second")),
    weekday: WEEKDAY_INDEX[pick("weekday")] ?? 0,
  };
}

function zoneOffsetMs(date: Date, timeZone: string): number {
  const p = zonedParts(date, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
  return asUtc - Math.floor(date.getTime() / 1000) * 1000;
}

/** The UTC instant of a wall-clock time in a zone (handles DST transitions). */
export function zonedTimeToUtcMs(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  timeZone: string,
): number {
  const naive = Date.UTC(year, month - 1, day, hour, minute, 0);
  let ts = naive - zoneOffsetMs(new Date(naive), timeZone);
  ts = naive - zoneOffsetMs(new Date(ts), timeZone);
  return ts;
}

export function localMinutes(parts: ZonedParts): number {
  return parts.hour * 60 + parts.minute;
}

const WEEKDAY_LABELS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTH_LABELS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Tue 3:30 PM" */
export function formatWallClock(parts: ZonedParts): string {
  const hour12 = parts.hour % 12 === 0 ? 12 : parts.hour % 12;
  const suffix = parts.hour < 12 ? "AM" : "PM";
  return `${WEEKDAY_LABELS[parts.weekday]} ${hour12}:${String(parts.minute).padStart(2, "0")} ${suffix}`;
}

/** "Tue 3:30 PM" in the given zone. */
export function formatInTimeZone(iso: string | number | Date, timeZone: string): string {
  const date = iso instanceof Date ? iso : new Date(iso);
  return formatWallClock(zonedParts(date, timeZone));
}

/** "Tuesday, November 12 at 3:30 PM" in the given zone. */
export function formatLongInTimeZone(iso: string | number | Date, timeZone: string): string {
  const date = iso instanceof Date ? iso : new Date(iso);
  const p = zonedParts(date, timeZone);
  const weekday = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"][p.weekday];
  const hour12 = p.hour % 12 === 0 ? 12 : p.hour % 12;
  const suffix = p.hour < 12 ? "AM" : "PM";
  return `${weekday}, ${MONTH_LABELS[p.month - 1]} ${p.day} at ${hour12}:${String(p.minute).padStart(2, "0")} ${suffix}`;
}

/* ------------------------------------------------------------------ */
/* Window evaluation                                                   */
/* ------------------------------------------------------------------ */

function isInside(window: TimingWindow, weekday: number, minutes: number): boolean {
  return window.days.includes(weekday) && minutes >= window.startMin && minutes < window.endMin;
}

/** How the current local moment sits against the audience's rhythm. */
export function statusForMoment(
  profile: AudienceProfile,
  weekday: number,
  minutes: number,
): SendTimingStatus {
  if (profile.avoidDays.includes(weekday)) return "avoid";
  if (profile.windows.some((window) => isInside(window, weekday, minutes))) return "optimal";
  const nearWindow = profile.windows.some(
    (window) =>
      window.days.includes(weekday) &&
      minutes >= window.startMin - 90 &&
      minutes <= window.endMin + 90,
  );
  if (nearWindow) return "fair";
  // Early morning and evening are genuinely poor for a first cold email.
  if (minutes < 6 * 60 || minutes >= 19 * 60) return "avoid";
  return "fair";
}

/** The next moment this prospect is inside one of their prime windows. */
export function nextWindowStartMs(
  profile: AudienceProfile,
  fromMs: number,
  timeZone: string,
): number | null {
  const base = zonedParts(new Date(fromMs), timeZone);
  for (let offset = 0; offset < 9; offset += 1) {
    const cursor = new Date(Date.UTC(base.year, base.month - 1, base.day + offset));
    const year = cursor.getUTCFullYear();
    const month = cursor.getUTCMonth() + 1;
    const day = cursor.getUTCDate();
    const weekday = cursor.getUTCDay();
    if (profile.avoidDays.includes(weekday)) continue;
    for (const window of profile.windows) {
      if (!window.days.includes(weekday)) continue;
      const ts = zonedTimeToUtcMs(
        year,
        month,
        day,
        Math.floor(window.startMin / 60),
        window.startMin % 60,
        timeZone,
      );
      if (ts > fromMs + 60_000) return ts;
    }
  }
  return null;
}

/**
 * When should this specific email be queued so it arrives in the prospect's
 * prime window? Inside a window it means "now"; otherwise the next window start.
 * Unknown timezone → send as soon as possible rather than pretend to know.
 */
export function nextOptimalSendTime(
  lead: LeadLike | null | undefined,
  campaign: CampaignLike | null | undefined,
  fromMs: number = Date.now(),
): string {
  const resolved = resolveLeadTimezoneDetail(lead, campaign);
  if (!resolved) return new Date(fromMs + 60_000).toISOString();

  const profile = classifyAudienceSchedule(lead, campaign);
  const now = zonedParts(new Date(fromMs), resolved.timeZone);
  if (statusForMoment(profile, now.weekday, localMinutes(now)) === "optimal") {
    return new Date(fromMs + 60_000).toISOString();
  }
  const next = nextWindowStartMs(profile, fromMs, resolved.timeZone);
  // A schedule never disappears: if no window exists in the next week, retry
  // in two hours instead of silently dropping the email.
  return new Date(next ?? fromMs + 2 * 60 * 60 * 1000).toISOString();
}

/* ------------------------------------------------------------------ */
/* Batch evaluation                                                    */
/* ------------------------------------------------------------------ */

export interface LeadTiming {
  /** The prospect id, so callers can split a real batch by timing. */
  leadId?: string;
  timeZone: string | null;
  schedule: AudienceScheduleKey;
  status: SendTimingStatus;
  /** "Tue 9:45 AM" in the prospect's zone, or null when unknown. */
  localTime: string | null;
  nextWindowIso: string | null;
  placeLabel: string | null;
}

export interface TimingEvaluation {
  status: SendTimingStatus;
  leadCount: number;
  knownCount: number;
  unknownCount: number;
  /** One friendly sentence. */
  headline: string;
  /** One supporting sentence, or empty when the headline says it all. */
  detail: string;
  /** The next prime moment for the batch, expressed in both clocks. */
  nextWindow: {
    iso: string;
    timeZone: string;
    yourLabel: string;
    theirLabel: string;
  } | null;
  perLead: LeadTiming[];
}

function placeLabelFor(lead: LeadLike | null | undefined): string | null {
  const location = (lead?.location ?? "").trim();
  if (!location) return null;
  const first = location.split(",")[0]?.trim();
  return first || null;
}

function representatives(perLead: LeadTiming[]): LeadTiming | null {
  const counts = new Map<string, number>();
  for (const item of perLead) {
    if (!item.timeZone) continue;
    counts.set(item.timeZone, (counts.get(item.timeZone) ?? 0) + 1);
  }
  let best: string | null = null;
  let bestCount = 0;
  for (const [zone, count] of counts) {
    if (count > bestCount) {
      best = zone;
      bestCount = count;
    }
  }
  return best ? perLead.find((item) => item.timeZone === best) ?? null : null;
}

/**
 * Evaluate a batch of leads right now, in the user's clock and each prospect's
 * local clock. `now` is injected so the result is reproducible in tests.
 */
export function evaluateSendTiming(
  leads: (LeadLike & { campaign?: CampaignLike | null })[],
  userTimeZone: string,
  now: Date = new Date(),
  campaignLookup?: Map<string, CampaignLike> | ((leadId?: string) => CampaignLike | null | undefined),
): TimingEvaluation {
  const nowMs = now.getTime();
  const userZone = isValidTimeZone(userTimeZone) ? userTimeZone : "UTC";
  const userNow = zonedParts(now, userZone);

  const perLead: LeadTiming[] = leads.map((lead) => {
    const leadId = (lead as { id?: string }).id;
    let campaign: CampaignLike | null | undefined = lead.campaign ?? null;
    if (!campaign && campaignLookup) {
      campaign = typeof campaignLookup === "function" ? campaignLookup(leadId) : null;
    }
    const resolved = resolveLeadTimezoneDetail(lead, campaign);
    const profile = classifyAudienceSchedule(lead, campaign);
    if (!resolved) {
      return {
        leadId,
        timeZone: null,
        schedule: profile.key,
        status: "fair",
        localTime: null,
        nextWindowIso: null,
        placeLabel: placeLabelFor(lead),
      };
    }
    const parts = zonedParts(now, resolved.timeZone);
    const status = statusForMoment(profile, parts.weekday, localMinutes(parts));
    const next = nextWindowStartMs(profile, nowMs, resolved.timeZone);
    return {
      leadId,
      timeZone: resolved.timeZone,
      schedule: profile.key,
      status,
      localTime: formatWallClock(parts),
      nextWindowIso: next ? new Date(next).toISOString() : null,
      placeLabel: placeLabelFor(lead),
    };
  });

  const known = perLead.filter((item) => item.timeZone);
  const unknownCount = perLead.length - known.length;

  if (leads.length === 0) {
    const profile = AUDIENCE_PROFILES.general;
    const status = statusForMoment(profile, userNow.weekday, localMinutes(userNow));
    return {
      status,
      leadCount: 0,
      knownCount: 0,
      unknownCount: 0,
      headline:
        status === "optimal"
          ? "Good hour to send — Tuesday to Thursday mornings get the most replies."
          : "No emails are queued yet, so there is no send window to time.",
      detail: "",
      nextWindow: null,
      perLead,
    };
  }

  const representative = representatives(perLead);
  const repProfile = representative
    ? AUDIENCE_PROFILES[representative.schedule]
    : AUDIENCE_PROFILES.general;
  const repZone = representative?.timeZone ?? userZone;

  const scores = known.map((item) => (item.status === "optimal" ? 2 : item.status === "fair" ? 1 : 0));
  const optimalShare = known.length ? scores.filter((score) => score === 2).length / known.length : 0;
  const avoidShare = known.length ? scores.filter((score) => score === 0).length / known.length : 0;

  let status: SendTimingStatus = "fair";
  if (known.length === 0) {
    status = statusForMoment(AUDIENCE_PROFILES.general, userNow.weekday, localMinutes(userNow));
  } else if (optimalShare >= 0.6) {
    status = "optimal";
  } else if (avoidShare >= 0.5) {
    status = "avoid";
  }

  const nextNext = representative?.nextWindowIso ?? null;
  const nextWindow = nextNext
    ? {
        iso: nextNext,
        timeZone: repZone,
        yourLabel: formatWallClock(zonedParts(new Date(nextNext), userZone)),
        theirLabel: formatWallClock(zonedParts(new Date(nextNext), repZone)),
      }
    : null;

  const theirClock = representative?.localTime ?? formatWallClock(userNow);
  const place = representative?.placeLabel;

  let headline = "";
  let detail = "";

  if (unknownCount === perLead.length) {
    const profile = AUDIENCE_PROFILES.general;
    const generalStatus = statusForMoment(profile, userNow.weekday, localMinutes(userNow));
    headline =
      generalStatus === "optimal"
        ? `Good timing — it's ${theirClock} for you, and that is a strong hour for cold email.`
        : `It's ${theirClock} for you — not the strongest hour. Add a city or phone number to a prospect and we'll time sends to their local morning.`;
    detail = "Prospect timezones are unknown, so this window is based on your own clock.";
  } else if (status === "optimal") {
    headline = `Nice timing — it's ${theirClock} for most of your batch. Great hour to land near the top of their inbox.`;
    detail = representative && repProfile.key !== "general" ? repProfile.note : "";
  } else if (status === "avoid") {
    headline = `Heads up — it's ${theirClock}${place ? ` in ${place}` : ""}. ${repProfile.note}`;
    detail = nextWindow
      ? `Your best window is ${nextWindow.yourLabel} your time (${nextWindow.theirLabel} theirs).`
      : "Their prime window is Tuesday to Thursday morning.";
  } else {
    headline = `Okay window — it's ${theirClock}${place ? ` in ${place}` : ""}. It will get read, just not at the best moment.`;
    detail = nextWindow
      ? `The stronger window is ${nextWindow.yourLabel} your time (${nextWindow.theirLabel} theirs).`
      : repProfile.note;
  }

  if (unknownCount > 0 && unknownCount < perLead.length) {
    detail = `${detail ? `${detail} ` : ""}${unknownCount} prospect${unknownCount === 1 ? "" : "s"} had no location, so ${unknownCount === 1 ? "it is" : "they are"} left out of the timing.`;
  }

  return {
    status,
    leadCount: perLead.length,
    knownCount: known.length,
    unknownCount,
    headline,
    detail: detail.trim(),
    nextWindow,
    perLead,
  };
}

/** A compact one-line version for the dashboard card. */
export function describeTiming(evaluation: TimingEvaluation): string {
  return evaluation.detail ? `${evaluation.headline} ${evaluation.detail}` : evaluation.headline;
}

/* ------------------------------------------------------------------ */
/* Learning from real results                                          */
/* ------------------------------------------------------------------ */

export interface BestTimeInsight {
  /** "Tue 3 PM" */
  label: string;
  /** How many of the tracked events fall in that slot. */
  count: number;
  sampleSize: number;
  /** Plain-English sentence for the UI. */
  sentence: string;
}

/**
 * A "best time so far" note built only from the account's own replies and
 * first opens. Repeat opens of the same send count once, and when
 * `sentMessageIds` is given, opens of messages outside the verified-sent
 * dataset are excluded — so the sample can never exceed sends + replies
 * (live bug: "16 of 36" beside 12 sends / 0 replies). Below `minEvents`
 * tracked replies/first-opens it returns null — no invented stats.
 */
export function bestSendTimeInsight(
  events: {
    replies?: { id?: string; received_at?: string | null; classification?: string | null }[];
    opens?: { opened_at?: string | null; message_id?: string | null }[];
    sentMessageIds?: Iterable<string>;
  },
  userTimeZone: string,
  minEvents = 15,
): BestTimeInsight | null {
  const zone = isValidTimeZone(userTimeZone) ? userTimeZone : "UTC";
  const stamps: string[] = [];
  const seenReplies = new Set<string>();
  for (const reply of events.replies ?? []) {
    if (!reply.received_at) continue;
    if (String(reply.classification ?? "").toLowerCase() === "bounce") continue;
    if (reply.id) {
      if (seenReplies.has(reply.id)) continue;
      seenReplies.add(reply.id);
    }
    stamps.push(reply.received_at);
  }
  const sentIds = events.sentMessageIds ? new Set(events.sentMessageIds) : null;
  const firstOpenByMessage = new Map<string, string>();
  for (const open of events.opens ?? []) {
    if (!open.opened_at) continue;
    if (sentIds && (!open.message_id || !sentIds.has(open.message_id))) continue;
    if (open.message_id) {
      const existing = firstOpenByMessage.get(open.message_id);
      if (!existing || open.opened_at < existing) {
        firstOpenByMessage.set(open.message_id, open.opened_at);
      }
    } else {
      stamps.push(open.opened_at);
    }
  }
  stamps.push(...firstOpenByMessage.values());
  if (stamps.length < minEvents) return null;

  const buckets = new Map<string, { count: number; weekday: number; hour: number }>();
  for (const stamp of stamps) {
    const date = new Date(stamp);
    if (Number.isNaN(date.getTime())) continue;
    const parts = zonedParts(date, zone);
    const hour = parts.hour;
    const key = `${parts.weekday}:${hour}`;
    const existing = buckets.get(key) ?? { count: 0, weekday: parts.weekday, hour };
    existing.count += 1;
    buckets.set(key, existing);
  }

  let best: { count: number; weekday: number; hour: number } | null = null;
  for (const bucket of buckets.values()) {
    if (!best || bucket.count > best.count) best = bucket;
  }
  if (!best || best.count < 3) return null;

  const hour12 = best.hour % 12 === 0 ? 12 : best.hour % 12;
  const suffix = best.hour < 12 ? "AM" : "PM";
  const label = `${WEEKDAY_LABELS[best.weekday]} ${hour12} ${suffix}`;
  return {
    label,
    count: best.count,
    sampleSize: stamps.length,
    sentence: `Best time so far: ${label} — ${best.count} of ${stamps.length} tracked replies and first opens landed then.`,
  };
}
