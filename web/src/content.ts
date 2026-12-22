export type ContentKind =
  | "movie"
  | "series"
  | "anime_movie"
  | "anime_series"
  | "course"
  | "documentary"
  | "show"
  | "podcast";

export type UnitMode = "standalone" | "episodic" | "course" | "chapter";

export type PlaybackUnit =
  | { mode: "standalone" }
  | { mode: "episodic"; season: number; episode: number }
  | { mode: "course"; module: number; lesson: number }
  | { mode: "chapter"; chapter: number };

export type ContentSpec = {
  kind: ContentKind;
  code: number;
  segment: string;
  aliases: readonly string[];
  label: string;
  tmdbType: "movie" | "tv" | null;
  unitMode: UnitMode;
  implemented: boolean;
  isAnime: boolean;
};

export const CONTENT_REGISTRY: readonly ContentSpec[] = [
  {
    kind: "movie",
    code: 1,
    segment: "filmes",
    aliases: ["filme", "movie", "movies"],
    label: "Filme",
    tmdbType: "movie",
    unitMode: "standalone",
    implemented: true,
    isAnime: false,
  },
  {
    kind: "series",
    code: 2,
    segment: "series",
    aliases: ["serie", "tv"],
    label: "Série",
    tmdbType: "tv",
    unitMode: "episodic",
    implemented: true,
    isAnime: false,
  },
  {
    kind: "anime_movie",
    code: 3,
    segment: "animes",
    aliases: ["anime", "anime-movie", "anime-movies"],
    label: "Anime",
    tmdbType: "movie",
    unitMode: "standalone",
    implemented: true,
    isAnime: true,
  },
  {
    kind: "anime_series",
    code: 4,
    segment: "animes",
    aliases: ["anime", "anime-series"],
    label: "Anime",
    tmdbType: "tv",
    unitMode: "episodic",
    implemented: true,
    isAnime: true,
  },
  {
    kind: "course",
    code: 5,
    segment: "cursos",
    aliases: ["curso", "course", "courses"],
    label: "Curso",
    tmdbType: null,
    unitMode: "course",
    implemented: false,
    isAnime: false,
  },
  {
    kind: "documentary",
    code: 6,
    segment: "documentarios",
    aliases: ["documentario", "documentary", "documentaries"],
    label: "Documentário",
    tmdbType: null,
    unitMode: "standalone",
    implemented: false,
    isAnime: false,
  },
  {
    kind: "show",
    code: 7,
    segment: "shows",
    aliases: ["show"],
    label: "Show",
    tmdbType: null,
    unitMode: "standalone",
    implemented: false,
    isAnime: false,
  },
  {
    kind: "podcast",
    code: 8,
    segment: "podcasts",
    aliases: ["podcast"],
    label: "Podcast",
    tmdbType: null,
    unitMode: "chapter",
    implemented: false,
    isAnime: false,
  },
];

const SPEC_BY_KIND = new Map<ContentKind, ContentSpec>(CONTENT_REGISTRY.map((s) => [s.kind, s]));
const KIND_BY_CODE = new Map<number, ContentKind>(CONTENT_REGISTRY.map((s) => [s.code, s.kind]));

export function getContentSpec(kind: ContentKind): ContentSpec {
  const spec = SPEC_BY_KIND.get(kind);
  if (!spec) throw new Error(`Unknown content kind: ${kind}`);
  return spec;
}

export function kindFromCode(code: number): ContentKind | null {
  return KIND_BY_CODE.get(code) ?? null;
}

export function matchesContentSegment(kind: ContentKind, rawSegment: string): boolean {
  const normalized = rawSegment.trim().toLowerCase();
  const spec = getContentSpec(kind);
  return spec.segment === normalized || spec.aliases.includes(normalized);
}

export function candidatesForSegment(rawSegment: string): ContentKind[] {
  const normalized = rawSegment.trim().toLowerCase();
  if (!normalized) return [];
  return CONTENT_REGISTRY.filter(
    (s) => s.segment === normalized || s.aliases.includes(normalized),
  ).map((s) => s.kind);
}

export function resolveSegmentKind(rawSegment: string, hasEpisodeParams: boolean): ContentKind | null {
  const normalized = rawSegment.trim().toLowerCase();
  if (normalized === "anime-movie" || normalized === "anime-movies") return "anime_movie";
  if (normalized === "anime-series") return "anime_series";
  const candidates = candidatesForSegment(normalized);
  if (!candidates.length) return null;
  if (candidates.includes("anime_movie") && candidates.includes("anime_series")) {
    return hasEpisodeParams ? "anime_series" : "anime_movie";
  }
  return candidates[0];
}

export function contentKindFromMedia(mediaType: "movie" | "tv", isAnime?: boolean): ContentKind {
  if (isAnime) return mediaType === "tv" ? "anime_series" : "anime_movie";
  return mediaType === "tv" ? "series" : "movie";
}

// ============================================================================
// Sqids v0.4 Codec (100% parity with Rust `sqids = "0.4.2"` in src/id.rs)
// ============================================================================

export const SQIDS_ALPHABET = "Pmx1b5sBwpRdiaguXC2heJZjonNqAVSyHv0TrF4Wl9QKYDM6zOkEG8IULt7f3c";
export const SQIDS_MIN_LENGTH = 6;

const SQIDS_BLOCKLIST: readonly string[] = [
  "0rgasm","1d10t","1d1ot","1di0t","1diot","1eccacu10","1eccacu1o","1eccacul0","1eccaculo",
  "1mbec11e","1mbec1le","1mbeci1e","1mbecile","a11upat0","a11upato","a1lupat0","a1lupato",
  "aand","ah01e","ah0le","aho1e","ahole","al1upat0","al1upato","allupat0","allupato","ana1",
  "ana1e","anal","anale","anus","arrapat0","arrapato","arsch","arse","ass","b00b","b00be",
  "b01ata","b0ceta","b0iata","b0ob","b0obe","b0sta","b1tch","b1te","b1tte","ba1atkar",
  "balatkar","bastard0","bastardo","batt0na","battona","bitch","bite","bitte","bo0b","bo0be",
  "bo1ata","boceta","boiata","boob","boobe","bosta","bran1age","bran1er","bran1ette","bran1eur",
  "bran1euse","branlage","branler","branlette","branleur","branleuse","c0ck","c0g110ne",
  "c0g11one","c0g1i0ne","c0g1ione","c0gl10ne","c0gl1one","c0gli0ne","c0glione","c0na",
  "c0nnard","c0nnasse","c0nne","c0u111es","c0u11les","c0u1l1es","c0u1lles","c0ui11es",
  "c0ui1les","c0uil1es","c0uilles","c11t","c11t0","c11to","c1it","c1it0","c1ito","cabr0n",
  "cabra0","cabrao","cabron","caca","cacca","cacete","cagante","cagar","cagare","cagna",
  "cara1h0","cara1ho","caracu10","caracu1o","caracul0","caraculo","caralh0","caralho",
  "cazz0","cazz1mma","cazzata","cazzimma","cazzo","ch00t1a","ch00t1ya","ch00tia","ch00tiya",
  "ch0d","ch0ot1a","ch0ot1ya","ch0otia","ch0otiya","ch1asse","ch1avata","ch1er","ch1ng0",
  "ch1ngadaz0s","ch1ngadazos","ch1ngader1ta","ch1ngaderita","ch1ngar","ch1ngo","ch1ngues",
  "ch1nk","chatte","chiasse","chiavata","chier","ching0","chingadaz0s","chingadazos",
  "chingader1ta","chingaderita","chingar","chingo","chingues","chink","cho0t1a","cho0t1ya",
  "cho0tia","cho0tiya","chod","choot1a","choot1ya","chootia","chootiya","cl1t","cl1t0",
  "cl1to","clit","clit0","clito","cock","cog110ne","cog11one","cog1i0ne","cog1ione",
  "cogl10ne","cogl1one","cogli0ne","coglione","cona","connard","connasse","conne","cou111es",
  "cou11les","cou1l1es","cou1lles","coui11es","coui1les","couil1es","couilles","cracker",
  "crap","cu10","cu1att0ne","cu1attone","cu1er0","cu1ero","cu1o","cul0","culatt0ne",
  "culattone","culer0","culero","culo","cum","cunt","d11d0","d11do","d1ck","d1ld0","d1ldo",
  "damn","de1ch","deich","depp","di1d0","di1do","dick","dild0","dildo","dyke","encu1e",
  "encule","enema","enf01re","enf0ire","enfo1re","enfoire","estup1d0","estup1do","estupid0",
  "estupido","etr0n","etron","f0da","f0der","f0ttere","f0tters1","f0ttersi","f0tze","f0utre",
  "f1ca","f1cker","f1ga","fag","fica","ficker","figa","foda","foder","fottere","fotters1",
  "fottersi","fotze","foutre","fr0c10","fr0c1o","fr0ci0","fr0cio","fr0sc10","fr0sc1o",
  "fr0sci0","fr0scio","froc10","froc1o","froci0","frocio","frosc10","frosc1o","frosci0",
  "froscio","fuck","g00","g0o","g0u1ne","g0uine","gandu","go0","goo","gou1ne","gouine",
  "gr0gnasse","grognasse","haram1","harami","haramzade","hund1n","hundin","id10t","id1ot",
  "idi0t","idiot","imbec11e","imbec1le","imbeci1e","imbecile","j1zz","jerk","jizz","k1ke",
  "kam1ne","kamine","kike","leccacu10","leccacu1o","leccacul0","leccaculo","m1erda",
  "m1gn0tta","m1gnotta","m1nch1a","m1nchia","m1st","mam0n","mamahuev0","mamahuevo","mamon",
  "masturbat10n","masturbat1on","masturbate","masturbati0n","masturbation","merd0s0",
  "merd0so","merda","merde","merdos0","merdoso","mierda","mign0tta","mignotta","minch1a",
  "minchia","mist","musch1","muschi","n1gger","neger","negr0","negre","negro","nerch1a",
  "nerchia","nigger","orgasm","p00p","p011a","p01la","p0l1a","p0lla","p0mp1n0","p0mp1no",
  "p0mpin0","p0mpino","p0op","p0rca","p0rn","p0rra","p0uff1asse","p0uffiasse","p1p1","p1pi",
  "p1r1a","p1rla","p1sc10","p1sc1o","p1sci0","p1scio","p1sser","pa11e","pa1le","pal1e",
  "palle","pane1e1r0","pane1e1ro","pane1eir0","pane1eiro","panele1r0","panele1ro",
  "paneleir0","paneleiro","patakha","pec0r1na","pec0rina","pecor1na","pecorina","pen1s",
  "pendej0","pendejo","penis","pip1","pipi","pir1a","pirla","pisc10","pisc1o","pisci0",
  "piscio","pisser","po0p","po11a","po1la","pol1a","polla","pomp1n0","pomp1no","pompin0",
  "pompino","poop","porca","porn","porra","pouff1asse","pouffiasse","pr1ck","prick","pussy",
  "put1za","puta","puta1n","putain","pute","putiza","puttana","queca","r0mp1ba11e",
  "r0mp1ba1le","r0mp1bal1e","r0mp1balle","r0mpiba11e","r0mpiba1le","r0mpibal1e",
  "r0mpiballe","rand1","randi","rape","recch10ne","recch1one","recchi0ne","recchione",
  "retard","romp1ba11e","romp1ba1le","romp1bal1e","romp1balle","rompiba11e","rompiba1le",
  "rompibal1e","rompiballe","ruff1an0","ruff1ano","ruffian0","ruffiano","s1ut","sa10pe",
  "sa1aud","sa1ope","sacanagem","sal0pe","salaud","salope","saugnapf","sb0rr0ne","sb0rra",
  "sb0rrone","sbattere","sbatters1","sbattersi","sborr0ne","sborra","sborrone","sc0pare",
  "sc0pata","sch1ampe","sche1se","sche1sse","scheise","scheisse","schlampe","schwachs1nn1g",
  "schwachs1nnig","schwachsinn1g","schwachsinnig","schwanz","scopare","scopata","sexy",
  "sh1t","shit","slut","sp0mp1nare","sp0mpinare","spomp1nare","spompinare","str0nz0",
  "str0nza","str0nzo","stronz0","stronza","stronzo","stup1d","stupid","succh1am1",
  "succh1ami","succhiam1","succhiami","sucker","t0pa","tapette","test1c1e","test1cle",
  "testic1e","testicle","tette","topa","tr01a","tr0ia","tr0mbare","tr1ng1er","tr1ngler",
  "tring1er","tringler","tro1a","troia","trombare","turd","twat","vaffancu10","vaffancu1o",
  "vaffancul0","vaffanculo","vag1na","vagina","verdammt","verga","w1chsen","wank","wichsen",
  "x0ch0ta","x0chota","xana","xoch0ta","xochota","z0cc01a","z0cc0la","z0cco1a","z0ccola",
  "z1z1","z1zi","ziz1","zizi","zocc01a","zocc0la","zocco1a","zoccola",
];

function shuffleAlphabet(alphabet: string[]): string[] {
  const chars = [...alphabet];
  for (let i = 0; i < chars.length - 1; i += 1) {
    const j = chars.length - 1 - i;
    const r = (i * j + chars[i].charCodeAt(0) + chars[j].charCodeAt(0)) % chars.length;
    const tmp = chars[i];
    chars[i] = chars[r];
    chars[r] = tmp;
  }
  return chars;
}

class SqidsCodec {
  private readonly alphabet: string[];
  private readonly alphabetSet: Set<string>;
  private readonly minLength: number;
  private readonly blocklist: readonly string[];

  constructor(alphabet: string, minLength: number, blocklist: readonly string[]) {
    const base = [...alphabet];
    this.alphabet = shuffleAlphabet(base);
    this.alphabetSet = new Set(this.alphabet);
    this.minLength = minLength;
    const lowerSet = new Set(base.map((c) => c.toLowerCase()));
    this.blocklist = blocklist
      .map((w) => w.toLowerCase())
      .filter((w) => w.length >= 3 && [...w].every((c) => lowerSet.has(c)));
  }

  encode(numbers: number[]): string {
    if (!numbers.length) return "";
    return this.encodeNumbers(numbers, 0);
  }

  decode(id: string): number[] {
    const ret: number[] = [];
    if (!id) return ret;
    for (const c of id) {
      if (!this.alphabetSet.has(c)) return ret;
    }
    const prefix = id[0];
    const offset = this.alphabet.indexOf(prefix);
    let alphabet = [
      ...this.alphabet.slice(offset),
      ...this.alphabet.slice(0, offset),
    ].reverse();

    let rest = id.slice(1);
    while (rest.length > 0) {
      const separator = alphabet[0];
      const chunks = rest.split(separator);
      if (chunks[0].length === 0) return ret;
      const value = this.toNumber(chunks[0], alphabet.slice(1));
      if (value === null) return [];
      ret.push(value);
      if (chunks.length > 1) {
        alphabet = shuffleAlphabet(alphabet);
      }
      rest = chunks.slice(1).join(separator);
    }
    return ret;
  }

  private encodeNumbers(numbers: number[], increment: number): string {
    if (increment > this.alphabet.length) {
      throw new Error("Reached max attempts to re-generate Sqid");
    }
    let offset = numbers.length;
    for (let i = 0; i < numbers.length; i += 1) {
      const v = numbers[i];
      offset += this.alphabet[v % this.alphabet.length].charCodeAt(0) + i;
    }
    offset = (offset % this.alphabet.length + increment) % this.alphabet.length;

    let alphabet = [
      ...this.alphabet.slice(offset),
      ...this.alphabet.slice(0, offset),
    ];
    const prefix = alphabet[0];
    alphabet = alphabet.reverse();
    const parts: string[] = [prefix];

    for (let i = 0; i < numbers.length; i += 1) {
      parts.push(this.toId(numbers[i], alphabet.slice(1)));
      if (i < numbers.length - 1) {
        parts.push(alphabet[0]);
        alphabet = shuffleAlphabet(alphabet);
      }
    }

    let id = parts.join("");
    if (this.minLength > id.length) {
      id += alphabet[0];
      while (this.minLength - id.length > 0) {
        alphabet = shuffleAlphabet(alphabet);
        const sliceLen = Math.min(this.minLength - id.length, alphabet.length);
        id += alphabet.slice(0, sliceLen).join("");
      }
    }

    if (this.isBlockedId(id)) {
      return this.encodeNumbers(numbers, increment + 1);
    }
    return id;
  }

  private toId(num: number, alphabet: string[]): string {
    const out: string[] = [];
    let result = num;
    const base = alphabet.length;
    do {
      out.unshift(alphabet[result % base]);
      result = Math.floor(result / base);
    } while (result > 0);
    return out.join("");
  }

  private toNumber(chunk: string, alphabet: string[]): number | null {
    let result = 0;
    const base = alphabet.length;
    for (const c of chunk) {
      const idx = alphabet.indexOf(c);
      if (idx < 0) return null;
      const next = result * base + idx;
      if (!Number.isSafeInteger(next)) return null;
      result = next;
    }
    return result;
  }

  private isBlockedId(id: string): boolean {
    const lower = id.toLowerCase();
    for (const word of this.blocklist) {
      if (word.length > lower.length) continue;
      if (lower.length <= 3 || word.length <= 3) {
        if (lower === word) return true;
      } else if (/\d/.test(word)) {
        if (lower.startsWith(word) || lower.endsWith(word)) return true;
      } else if (lower.includes(word)) {
        return true;
      }
    }
    return false;
  }
}

const SQIDS = new SqidsCodec(SQIDS_ALPHABET, SQIDS_MIN_LENGTH, SQIDS_BLOCKLIST);

export function encodeContentId(kind: ContentKind, id: number): string {
  if (!Number.isInteger(id) || id <= 0) {
    throw new Error("content id must be a positive integer");
  }
  const spec = getContentSpec(kind);
  return SQIDS.encode([spec.code, id]);
}

export function decodeContentId(raw: string): { kind: ContentKind; id: number } | null {
  if (!raw || raw.length > 64 || !/^[A-Za-z0-9]+$/.test(raw)) return null;
  const nums = SQIDS.decode(raw);
  if (nums.length !== 2) return null;
  const [code, id] = nums;
  if (!Number.isSafeInteger(id) || id <= 0) return null;
  const kind = kindFromCode(code);
  if (!kind) return null;
  if (SQIDS.encode([code, id]) !== raw) return null;
  return { kind, id };
}

export function slugifyTitle(title: string): string {
  return title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 72);
}

export function buildContentSlug(title: string | undefined, kind: ContentKind, id: number): string {
  const sqid = encodeContentId(kind, id);
  const slug = title ? slugifyTitle(title) : "";
  return slug ? `${slug}-${sqid}` : sqid;
}

export type ParsedIdSegment = {
  kind: ContentKind | null;
  id: number;
  sqid: string | null;
  slug: string | null;
  isLegacyNumeric: boolean;
};

export function parseIdSegment(rawSegment: string): ParsedIdSegment | null {
  const trimmed = rawSegment.trim();
  if (!trimmed || trimmed.length > 256 || trimmed.startsWith("-") || trimmed.includes("/")) {
    return null;
  }
  const lastDash = trimmed.lastIndexOf("-");
  if (lastDash > 0) {
    const slug = trimmed.slice(0, lastDash);
    const idPart = trimmed.slice(lastDash + 1);
    if (!slug || !idPart || !/^[a-z0-9-]+$/.test(slug)) return null;
    const decoded = decodeContentId(idPart);
    if (!decoded) return null;
    return {
      kind: decoded.kind,
      id: decoded.id,
      sqid: idPart,
      slug,
      isLegacyNumeric: false,
    };
  }
  if (/^\d+$/.test(trimmed)) {
    const num = Number.parseInt(trimmed, 10);
    if (!Number.isSafeInteger(num) || num <= 0) return null;
    return {
      kind: null,
      id: num,
      sqid: null,
      slug: null,
      isLegacyNumeric: true,
    };
  }
  const decoded = decodeContentId(trimmed);
  if (!decoded) return null;
  return {
    kind: decoded.kind,
    id: decoded.id,
    sqid: trimmed,
    slug: null,
    isLegacyNumeric: false,
  };
}
