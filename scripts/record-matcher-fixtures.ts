#!/usr/bin/env bun
/**
 * Records the matcher golden set (PLAN §10):
 * `bun scripts/record-matcher-fixtures.ts [targets|obscure|candidates|retag|all] [group,group…]`
 * (a group list re-records only those groups and leaves the others untouched).
 *
 * - `targets`: resolves every seed below against the Deezer public API (an independent catalog) into a canonical
 *   MatchTarget (title incl. version, contributors, duration, ISRC). Cached in $WV_MATCHER_CACHE
 *   (default /tmp/wv-matcher-targets.json). `obscure` appends long-tail Deezer tracks to that cache.
 * - `candidates`: runs exactly the searches `findCandidates` can issue with the production YTM client (ISRC songs
 *   search, songs top 5 for the query, videos top 3) and writes `test/fixtures/matcher/<group>.json`.
 * - `retag`: after labeling, tags each case with the non-Latin scripts of its target and labeled matches.
 *
 * Labels are never computed here. An existing case keeps its `expected`/`acceptable`/`note` when its candidate ids are
 * unchanged; new or changed cases get `expected: "UNLABELED"`, which fails the golden test until a human labels it by
 * recording identity. All network calls are throttled to ≤ 2 req/s.
 */
import { mkdir } from "node:fs/promises";
import type { MatchTarget } from "../src/core/match/score.ts";
import { normalize, normTitle } from "../src/core/text/normalize.ts";
import { createYtMusicClient } from "../src/providers/ytmusic/client.ts";
import { candidateQuery } from "../src/providers/ytmusic/match.ts";
import type { ProviderTrack } from "../src/providers/types.ts";

type Seed = TitleSeed | TopSeed | IdSeed;

/** One Deezer track by id. */
interface IdSeed {
  id: number;
}

/** The artist's `n` most popular Deezer tracks. */
interface TopSeed {
  top: number;
  n: number;
}

interface TitleSeed {
  /** Deezer artist (search term and filter). */
  a: string;
  /** Deezer title search term. */
  t: string;
  /** Substring the chosen Deezer title must contain (case-insensitive). */
  must?: string;
  /** Substring the chosen Deezer album title must contain. */
  album?: string;
  tags?: string[];
}

const SEEDS: Record<string, Seed[]> = {
  live: [
    { a: "Queen", t: "Bohemian Rhapsody", must: "Live Aid" },
    { a: "Nirvana", t: "About A Girl", must: "Unplugged" },
    { a: "Nirvana", t: "The Man Who Sold The World", must: "Unplugged" },
    { a: "Eagles", t: "Hotel California", must: "Live" },
    { a: "Eric Clapton", t: "Layla", must: "Live" },
    { a: "Johnny Cash", t: "Folsom Prison Blues", must: "Live" },
    { a: "Oasis", t: "Wonderwall", must: "Live" },
    { a: "Coldplay", t: "Fix You", must: "Live" },
    { a: "Ed Sheeran", t: "Thinking Out Loud", must: "Live" },
    { a: "Adele", t: "Someone Like You", must: "Live" },
    { a: "Metallica", t: "Nothing Else Matters", must: "Live" },
    { a: "Linkin Park", t: "Numb", must: "Live" },
    { a: "Bob Marley & The Wailers", t: "No Woman, No Cry", must: "Live" },
    { a: "Peter Frampton", t: "Show Me The Way", album: "Comes Alive" },
    { a: "Arctic Monkeys", t: "Do I Wanna Know?", must: "Live" },
    { a: "The Killers", t: "Mr. Brightside", must: "Live" },
    { a: "Billie Eilish", t: "bad guy", must: "Live" },
    { a: "Dire Straits", t: "Sultans Of Swing", must: "Live" },
    { a: "Fleetwood Mac", t: "Landslide", must: "Live" },
    { a: "Muse", t: "Knights Of Cydonia", must: "Live" },
    { a: "Bruce Springsteen", t: "Thunder Road", must: "Live" },
    { a: "Red Hot Chili Peppers", t: "Californication", must: "Live" },
    { a: "Kiss", t: "Rock And Roll All Nite", must: "Live" },
    { a: "Cheap Trick", t: "I Want You To Want Me", must: "Live" },
    { a: "Pearl Jam", t: "Black", must: "Live" },
    { a: "Eagles", t: "Hotel California" },
    { a: "Oasis", t: "Wonderwall" },
    { a: "Nirvana", t: "Come As You Are" },
    { a: "Coldplay", t: "Yellow" },
    { a: "Metallica", t: "Nothing Else Matters" },
    { a: "Queen", t: "Somebody To Love" },
    { a: "Kings of Leon", t: "Use Somebody" },
    { a: "Radiohead", t: "Karma Police" },
    { a: "The Cranberries", t: "Zombie" },
  ],
  remaster: [
    { a: "The Beatles", t: "Here Comes The Sun", must: "Remaster" },
    { a: "The Beatles", t: "Let It Be", must: "Remaster" },
    { a: "The Beatles", t: "Come Together", must: "Remaster" },
    { a: "The Beatles", t: "Yesterday", must: "Remaster" },
    { a: "The Beatles", t: "Hey Jude", must: "Remaster" },
    { a: "Pink Floyd", t: "Wish You Were Here", must: "Remaster" },
    { a: "Pink Floyd", t: "Money", must: "Remaster" },
    { a: "Pink Floyd", t: "Comfortably Numb", must: "Remaster" },
    { a: "Led Zeppelin", t: "Stairway to Heaven", must: "Remaster" },
    { a: "Led Zeppelin", t: "Whole Lotta Love", must: "Remaster" },
    { a: "David Bowie", t: "Heroes", must: "Remaster" },
    { a: "David Bowie", t: "Life On Mars?", must: "Remaster" },
    { a: "David Bowie", t: "Space Oddity", must: "Remaster" },
    { a: "Queen", t: "Don't Stop Me Now", must: "Remaster" },
    { a: "Queen", t: "Under Pressure", must: "Remaster" },
    { a: "Fleetwood Mac", t: "Dreams", must: "Remaster" },
    { a: "The Doors", t: "Light My Fire", must: "Remaster" },
    { a: "Elton John", t: "Rocket Man", must: "Remaster" },
    { a: "Simon & Garfunkel", t: "The Sound of Silence" },
    { a: "Creedence Clearwater Revival", t: "Fortunate Son" },
    { a: "The Police", t: "Every Breath You Take", must: "Remaster" },
    { a: "Eurythmics", t: "Sweet Dreams", must: "Remaster" },
    { a: "Toto", t: "Africa" },
    { a: "a-ha", t: "Take On Me", must: "Remaster" },
    { a: "Kate Bush", t: "Running Up That Hill", must: "Remaster" },
    { a: "Talking Heads", t: "Once in a Lifetime", must: "Remaster" },
    { a: "Blondie", t: "Heart Of Glass", must: "Remaster" },
    { a: "The Clash", t: "London Calling", must: "Remaster" },
    { a: "The Rolling Stones", t: "Gimme Shelter", must: "Remaster" },
    { a: "Deep Purple", t: "Smoke On The Water", must: "Remaster" },
    { a: "Black Sabbath", t: "Paranoid", must: "Remaster" },
    { a: "The Who", t: "Baba O'Riley", must: "Remaster" },
    { a: "Electric Light Orchestra", t: "Mr. Blue Sky" },
    { a: "Bee Gees", t: "Stayin' Alive", must: "Remaster" },
  ],
  "same-title": [
    { a: "Lionel Richie", t: "Hello" },
    { a: "Depeche Mode", t: "Halo" },
    { a: "TLC", t: "Creep" },
    { a: "Kanye West", t: "Stronger" },
    { a: "Usher", t: "Burn" },
    { a: "Nine Inch Nails", t: "Hurt" },
    { a: "Leonard Cohen", t: "Hallelujah" },
    { a: "Bob Dylan", t: "All Along the Watchtower" },
    { a: "Dolly Parton", t: "I Will Always Love You" },
    { a: "Otis Redding", t: "Respect" },
    { a: "Gloria Jones", t: "Tainted Love" },
    { a: "The Zutons", t: "Valerie" },
    { a: "Tori Amos", t: "Smells Like Teen Spirit" },
    { a: "Gary Jules", t: "Mad World" },
    { a: "Muse", t: "Feeling Good" },
    { a: "Fleetwood Mac", t: "Black Magic Woman" },
    { a: "Kris Kristofferson", t: "Me and Bobby McGee" },
    { a: "The Isley Brothers", t: "Twist and Shout" },
    { a: "Badfinger", t: "Without You" },
    { a: "Rihanna", t: "Stay" },
    { a: "Beyoncé", t: "Sorry" },
    { a: "Nine Inch Nails", t: "Closer" },
    { a: "Maroon 5", t: "Animals" },
    { a: "ZHU", t: "Faded" },
    { a: "Del Shannon", t: "Runaway" },
    { a: "Prince", t: "Nothing Compares 2 U" },
    { a: "Måns Zelmerlöw", t: "Heroes" },
    { a: "Indila", t: "Love Story" },
    { a: "Jeff Buckley", t: "Hallelujah" },
    { a: "Johnny Cash", t: "Hurt" },
    { a: "Aretha Franklin", t: "Respect" },
    { a: "Soft Cell", t: "Tainted Love" },
    { a: "Harry Nilsson", t: "Without You" },
    { a: "Cyndi Lauper", t: "Time After Time" },
    { a: "Evanescence", t: "Bring Me To Life" },
  ],
  // Deezer artist ids (many CJK majors are catalogued under their native and romanized names separately).
  "non-latin": [
    { top: 4505880, n: 3 }, // Кино
    { top: 4913467, n: 2 }, // Земфира
    { top: 4394822, n: 2 }, // Сплин
    { top: 4487263, n: 2 }, // ДДТ
    { top: 397415, n: 2 }, // Ленинград
    { top: 4237492, n: 2 }, // Король и Шут
    { top: 296604, n: 2 }, // Mumiy Troll
    { top: 4546074, n: 2 }, // Би-2
    { top: 11052788, n: 2 }, // Монеточка
    { top: 108153772, n: 3 }, // YOASOBI
    { top: 121146382, n: 3 }, // Ado
    { top: 11446160, n: 2 }, // LiSA
    { top: 8623006, n: 2 }, // Aimer
    { top: 12944623, n: 2 }, // King Gnu
    { top: 7579730, n: 2 }, // Official HIGE DANdism
    { top: 5289039, n: 2 }, // Kenshi Yonezu
    { top: 7232650, n: 1 }, // 米津玄師
    { top: 6982223, n: 2 }, // BTS
    { top: 2810121, n: 3 }, // IU
    { top: 9197006, n: 2 }, // AKMU
    { top: 65209, n: 2 }, // BIGBANG
    { top: 178008437, n: 2 }, // NewJeans
    { top: 10803980, n: 2 }, // BLACKPINK
    { top: 3849141, n: 2 }, // 10cm
    { top: 99345, n: 2 }, // Amr Diab
    { top: 211187, n: 2 }, // Fairuz
    { top: 11088, n: 2 }, // Nancy Ajram
    { top: 1236161, n: 2 }, // Umm Kulthum
    { top: 4685792, n: 2 }, // Mohammed Abdo
    { top: 722, n: 2 }, // Elissa
    { top: 69175, n: 2 }, // Jay Chou
    { top: 13748, n: 2 }, // 五月天
    { top: 17240, n: 2 }, // 林俊傑
    { top: 15781, n: 2 }, // 陳奕迅
    { top: 254379, n: 2 }, // Bodyslam
    { top: 3618691, n: 2 }, // Omer Adam
    { top: 7732978, n: 1 }, // Noa Kirel
    { top: 3830821, n: 2 }, // Arijit Singh
  ],
  feat: [
    { a: "Daft Punk", t: "Get Lucky", must: "feat" },
    { a: "Mark Ronson", t: "Uptown Funk" },
    { a: "The Kid LAROI", t: "Stay" },
    { a: "Major Lazer", t: "Lean On" },
    { a: "Wiz Khalifa", t: "See You Again" },
    { a: "Clean Bandit", t: "Rockabye" },
    { a: "Calvin Harris", t: "One Kiss" },
    { a: "Luis Fonsi", t: "Despacito" },
    { a: "Post Malone", t: "Sunflower" },
    { a: "Eminem", t: "Love The Way You Lie" },
    { a: "Rihanna", t: "Umbrella" },
    { a: "Gotye", t: "Somebody That I Used To Know" },
    { a: "Macklemore & Ryan Lewis", t: "Can't Hold Us" },
    { a: "Pitbull", t: "Timber" },
    { a: "Swedish House Mafia", t: "Don't You Worry Child" },
    { a: "The Weeknd", t: "Starboy" },
    { a: "Drake", t: "One Dance" },
    { a: "Justin Bieber", t: "Peaches" },
    { a: "Sia", t: "Cheap Thrills", must: "feat" },
    { a: "DJ Snake", t: "Taki Taki" },
    { a: "Shakira", t: "Hips Don't Lie" },
    { a: "Doja Cat", t: "Kiss Me More" },
    { a: "Ed Sheeran", t: "I Don't Care" },
    { a: "Marshmello", t: "Happier" },
    { a: "The Chainsmokers", t: "Something Just Like This" },
    { a: "Beyoncé", t: "Crazy In Love" },
    { a: "Bad Bunny", t: "DÁKITI" },
    { a: "Nelly", t: "Dilemma" },
    { a: "Jason Derulo", t: "Savage Love" },
    { a: "Kygo", t: "Firestone" },
    { a: "Rosalía", t: "LA FAMA" },
    { a: "Billie Eilish", t: "lovely" },
    { a: "Charli xcx", t: "Guess", must: "Billie" },
  ],
  decoy: [
    { a: "Lady Gaga", t: "Bloody Mary" },
    { a: "Miguel", t: "Sure Thing" },
    { a: "Steve Lacy", t: "Bad Habit" },
    { a: "Rema", t: "Calm Down" },
    { a: "Tom Odell", t: "Another Love" },
    { a: "Duncan Laurence", t: "Arcade" },
    { a: "David Kushner", t: "Daylight" },
    { a: "SZA", t: "Kill Bill" },
    { a: "FIFTY FIFTY", t: "Cupid", must: "Twin" },
    { a: "The Neighbourhood", t: "Sweater Weather" },
    { a: "Øneheart", t: "snowfall" },
    { a: "Joji", t: "Glimpse of Us" },
    { a: "Glass Animals", t: "Heat Waves" },
    { a: "Arctic Monkeys", t: "I Wanna Be Yours" },
    { a: "Mitski", t: "My Love Mine All Mine" },
    { a: "Cigarettes After Sex", t: "Apocalypse" },
    { a: "Eminem", t: "Mockingbird" },
    { a: "Lana Del Rey", t: "Summertime Sadness" },
    { a: "Imagine Dragons", t: "Believer" },
    { a: "Harry Styles", t: "As It Was" },
    { a: "Hozier", t: "Take Me To Church" },
    { a: "The Weeknd", t: "Die For You" },
    { a: "Ruth B.", t: "Dandelions" },
    { a: "JVKE", t: "golden hour" },
    { a: "Djo", t: "End of Beginning" },
    { a: "Sabrina Carpenter", t: "Espresso" },
    { a: "Teddy Swims", t: "Lose Control" },
    { a: "Chris Isaak", t: "Wicked Game" },
    { a: "Lil Nas X", t: "Old Town Road", must: "Remix" },
    { a: "Elton John", t: "Cold Heart", must: "PNAU" },
    { a: "Radiohead", t: "Creep", must: "Acoustic" },
    { a: "Lady Gaga", t: "Bloody Mary", must: "Sped" },
    { a: "SZA", t: "Kill Bill", must: "Sped" },
    { a: "Tones And I", t: "Dance Monkey" },
    { a: "Coolio", t: "Gangsta's Paradise" },
    { a: "Gnarls Barkley", t: "Crazy" },
    { a: "Ruelle", t: "Game of Survival" },
  ],
  // Alternate versions of famous recordings (re-recordings, demos, mixes, other live dates): YTM often returns the
  // famous one, sometimes at the same length.
  versions: [
    { a: "Taylor Swift", t: "Love Story" },
    { a: "Taylor Swift", t: "Love Story", must: "Taylor" },
    { a: "Taylor Swift", t: "Blank Space" },
    { a: "Taylor Swift", t: "Blank Space", must: "Taylor" },
    { a: "Taylor Swift", t: "You Belong With Me" },
    { a: "Taylor Swift", t: "You Belong With Me", must: "Taylor" },
    { a: "Taylor Swift", t: "Shake It Off", must: "Taylor" },
    { a: "Taylor Swift", t: "Style", must: "Taylor" },
    { a: "Taylor Swift", t: "Mine", must: "Taylor" },
    { a: "Nirvana", t: "Smells Like Teen Spirit", must: "Butch Vig" },
    { a: "Nirvana", t: "Smells Like Teen Spirit", must: "Del Mar" },
    { a: "Nirvana", t: "Smells Like Teen Spirit", must: "Reading" },
    { a: "Nirvana", t: "Lithium", must: "Live" },
    { a: "The Beatles", t: "While My Guitar Gently Weeps", must: "Esher" },
    { a: "The Beatles", t: "While My Guitar Gently Weeps", must: "2018 Mix" },
    { a: "The Beatles", t: "Come Together", must: "2019 Mix" },
    { a: "The Beatles", t: "Here Comes The Sun", must: "2019 Mix" },
    { a: "Coldplay", t: "Yellow", must: "Sydney" },
    { a: "Coldplay", t: "Yellow", must: "Buenos Aires" },
    { a: "Metallica", t: "Enter Sandman", must: "Live" },
    { a: "Metallica", t: "One", must: "Live" },
    { a: "David Bowie", t: "Space Oddity", must: "Mono" },
    { a: "Def Leppard", t: "Pour Some Sugar On Me", must: "2012" },
    { a: "Avicii", t: "Wake Me Up", must: "Acoustic" },
    { a: "The Weeknd", t: "Blinding Lights", must: "Chromatics" },
    { a: "The Weeknd", t: "Save Your Tears", must: "Remix" },
    { a: "Dua Lipa", t: "Levitating", must: "DaBaby" },
    { a: "Ed Sheeran", t: "Shape of You", must: "Acoustic" },
    { a: "Ed Sheeran", t: "Perfect", must: "Symphony" },
    { a: "Ed Sheeran", t: "Perfect", must: "Duet" },
    { a: "Imagine Dragons", t: "Radioactive", must: "Kendrick" },
    { a: "R.E.M.", t: "Losing My Religion", must: "Live" },
    { a: "Fleetwood Mac", t: "Dreams", must: "Take" },
    { a: "Joy Division", t: "Love Will Tear Us Apart", must: "Pennine" },
    { a: "Michael Jackson", t: "Billie Jean", must: "Demo" },
    { a: "Whitney Houston", t: "I Wanna Dance With Somebody", must: "Kygo" },
    { a: "Lewis Capaldi", t: "Someone You Loved", must: "Live" },
    { a: "Arctic Monkeys", t: "505", must: "Live" },
    { a: "Daft Punk", t: "Harder, Better, Faster, Stronger", must: "Alive" },
    { a: "Radiohead", t: "Creep", must: "Live" },
  ],
  // Sessions recorded for Deezer or another platform (session, "Recorded at …"): mostly absent from YTM, whose results
  // are the studio versions of the same songs — the "no match" cases.
  exclusive: [
    { id: 101009296 }, // Algiers — Blood (Recorded at Deezer, Paris)
    { id: 1050294942 }, // George Ezra — Budapest (Deezer Session)
    { id: 1051777652 }, // John Legend — Bigger Love (Recorded at home for Deezer)
    { id: 1126782882 }, // Demi Lovato — I'll Be Home For Christmas (Recorded at Spotify Studios NYC)
    { id: 1262003912 }, // Birdy — Loneliness – Deezer Sessions
    { id: 1262003922 }, // Birdy — A Case Of You – Deezer Sessions
    { id: 1279418582 }, // The Staves — Good Woman – Deezer Sessions
    { id: 127310481 }, // Christophe Maé — Il est où le bonheur (Deezer Session)
    { id: 131238998 }, // Glass Animals — Gooey (Deezer Session)
    { id: 1363267002 }, // Hozier — Say My Name (Recorded At Spotify Studios NYC)
    { id: 1406079572 }, // Tayla Parx — Fast Car/Wannabe (recorded at Grey Noise)
    { id: 1557742822 }, // Taylor Swift — All Too Well (Sad Girl Autumn Version)
    { id: 1628091312 }, // Sam Fender — Spit Of You (Recorded At Newcastle Arena)
    { id: 1748366457 }, // Foxes — Body Suit (Recorded for Deezer in London)
    { id: 2061594717 }, // Courtney Barnett — City Looks Pretty (Recorded at Le Bataclan)
    { id: 2133594107 }, // Alessia Cara — I'm Like A Bird (Recorded at Spotify Studios NYC)
    { id: 2577888422 }, // Gregory Porter — Everything's Not Lost (Deezer Sessions)
    { id: 2864112382 }, // Paris Paloma — boys, bugs and men (Recorded at Artistic Palace Studios)
    { id: 3023567221 }, // Sad Night Dynamite — Wake Up, Pass Out (Recorded at Artistic Palace Studios)
    { id: 3048018851 }, // Vitaa — Ton amoureuse (Deezer Sessions)
    { id: 3493519281 }, // YUNGBLUD — Zombie (Recorded at Hansa Studios)
    { id: 3658038 }, // Paolo Nutini — Last Request (Recorded at Bush Studios)
    { id: 406824652 }, // Anne-Marie — Alarm (Deezer Next Live Session)
    { id: 588241442 }, // Rhye — Taste (Recorded at Metropolis Studios)
    { id: 601376762 }, // Luan Santana — Vingança (Gravado Na Deezer)
    { id: 605687632 }, // Shaka Ponk — Blacklisted (Live @ Deezer Session)
    { id: 612486562 }, // Odezenne — Bouche à lèvres (deezer session)
    { id: 61885075 }, // Lilly Wood And The Prick — Where I Want to Be (California) [Deezer Session]
    { id: 651513882 }, // Blues Pills — Lady in Gold (Deezer Live Session)
    { id: 680897142 }, // Gavin James — Glow (Recorded at Deezer, Sao Paulo)
    { id: 82579216 }, // Ed Sheeran — Thinking out Loud (Deezer Sessions)
    { id: 834479092 }, // Elisha Banai — לב רעב (Deezer Session)
    { id: 835689192 }, // Liam Payne — Live Forever – Deezer Session
    { id: 89413445 }, // Royal Blood — Out of the Black (Live from Deezer Sessions)
    { id: 89860919 }, // Black M — Sur ma route (Deezer session)
    { id: 1555231712 }, // Ed Sheeran — Shivers (Recorded at the Centre Pompidou)
    { id: 2688601362 }, // Rachel Chinouriri — Fix You (Recorded at Artistic Palace Studios)
    { id: 3790084682 }, // Joan Jett and the Blackhearts — Little Drummer Boy (Spotify Studios)
    { id: 1148635232 }, // George Ezra — White Christmas (Recorded at Air Studios)
  ],
  // Indic scripts: Deezer catalogs these mostly as small devotional/indie releases with many same-title uploads.
  indic: [
    { id: 4129074541 }, // Priya Sharma — हनुमान चालीसा_
    { id: 3233655501 }, // Naveen Kumar — हनुमान चालीसा
    { id: 4073482861 }, // Raju Sajan — हनुमान चालीसा
    { id: 4366479801 }, // Macvirus — तुम ही हो
    { id: 3371872491 }, // OneNote Music Entertainment — तुम ही हो
    { id: 4076718181 }, // Alina Crest — तुम ही हो
    { id: 3927806711 }, // Bhakti Bhajan NZ — गायत्री मंत्र
    { id: 4347753732 }, // Halchal Rangeela — गायत्री मंत्र
    { id: 3415680531 }, // Vinit Tripathi — गायत्री मंत्र
    { id: 3614567772 }, // கானல்வரி — தமிழ்
    { id: 2747632431 }, // Sirkazhi Govindarajan — அல்லாஹ் அல்லாஹ்
    { id: 4065196561 }, // DK Darvesh — Sambhaal Punjabi Nu
    { id: 3974479081 }, // Nyxelle — ਰਕ਼ਸਧੁਨ - Raqsdhun
  ],
  "radio-edit": [
    { a: "Avicii", t: "Levels", must: "Radio" },
    { a: "Darude", t: "Sandstorm", must: "Radio" },
    { a: "Faithless", t: "Insomnia", must: "Edit" },
    { a: "Robert Miles", t: "Children", must: "Edit" },
    { a: "Eric Prydz", t: "Call On Me", must: "Radio" },
    { a: "Calvin Harris", t: "Feel So Close", must: "Radio" },
    { a: "Swedish House Mafia", t: "Save The World", must: "Radio" },
    { a: "Alice Deejay", t: "Better Off Alone" },
    { a: "Stardust", t: "Music Sounds Better With You" },
    { a: "Modjo", t: "Lady", must: "Radio" },
    { a: "Martin Garrix", t: "Animals", must: "Radio" },
    { a: "Tiësto", t: "Adagio For Strings", must: "Radio" },
    { a: "ATB", t: "9 PM", must: "Radio" },
    { a: "Fatboy Slim", t: "Praise You", must: "Radio" },
    { a: "Gigi D'Agostino", t: "L'Amour Toujours" },
    { a: "Haddaway", t: "What Is Love" },
    { a: "Mr. Probz", t: "Waves", must: "Robin Schulz" },
    { a: "Lost Frequencies", t: "Are You With Me", must: "Radio" },
    { a: "Klingande", t: "Jubel", must: "Radio" },
    { a: "Duke Dumont", t: "Ocean Drive" },
    { a: "Benny Benassi", t: "Satisfaction", must: "Radio" },
    { a: "Bob Sinclar", t: "World Hold On", must: "Radio" },
    { a: "Avicii", t: "Levels", must: "Original" },
    { a: "Eiffel 65", t: "Blue (Da Ba Dee)" },
    { a: "Daft Punk", t: "One More Time", must: "Radio" },
    { a: "Kungs", t: "This Girl", must: "Radio" },
    { a: "Sash!", t: "Ecuador" },
    { a: "Robin Schulz", t: "Sugar", must: "Radio" },
    { a: "The Prodigy", t: "Firestarter", must: "Edit" },
    { a: "Underworld", t: "Born Slippy", must: "Edit" },
  ],
};

/** Words that mark a different version; a Deezer title with one the seed doesn't ask for is skipped. */
const VERSION_WORDS = [
  "live",
  "remix",
  "mix",
  "edit",
  "acoustic",
  "instrumental",
  "karaoke",
  "sped",
  "slowed",
  "demo",
  "version",
  "unplugged",
  "session",
  "mono",
  "remaster",
  "remastered",
  "dub",
  "extended",
  "rehearsal",
  "take",
];

const CACHE = process.env.WV_MATCHER_CACHE ?? "/tmp/wv-matcher-targets.json";
const OUT_DIR = new URL("../test/fixtures/matcher/", import.meta.url);

interface RecordedTarget {
  group: string;
  tags: string[];
  deezerId: number;
  target: MatchTarget;
}

let lastCall = 0;
/** ≤ 2 requests per second across every provider. */
async function throttle(): Promise<void> {
  const wait = lastCall + 500 - Date.now();
  if (wait > 0) await Bun.sleep(wait);
  lastCall = Date.now();
}

async function deezer<T>(path: string): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await throttle();
    const res = await fetch(`https://api.deezer.com${path}`);
    const body = (await res.json()) as T & { error?: { code?: number; message?: string } };
    if (body.error === undefined) return body;
    // Code 4 = quota exceeded: back off and retry.
    if (body.error.code === 4 && attempt < 5) {
      await Bun.sleep(5000);
      continue;
    }
    throw new Error(`deezer ${path}: ${body.error.message ?? "error"}`);
  }
}

interface DzSearchItem {
  id: number;
  title: string;
  rank: number;
  artist: { name: string };
  album: { title: string };
}
interface DzTrack {
  id: number;
  title: string;
  isrc?: string;
  duration: number;
  contributors?: { name: string; role: string }[];
  artist: { name: string };
  album: { title: string };
}

function versionWords(s: string): string[] {
  const words = normalize(s).split(" ");
  return VERSION_WORDS.filter((w) => words.includes(w));
}

async function resolveSeed(seed: Seed): Promise<DzTrack[]> {
  if ("id" in seed) return [await deezer<DzTrack>(`/track/${seed.id}`)];
  if ("top" in seed) {
    const res = await deezer<{ data: { id: number }[] }>(`/artist/${seed.top}/top?limit=${seed.n}`);
    const out: DzTrack[] = [];
    for (const d of res.data) out.push(await deezer<DzTrack>(`/track/${d.id}`));
    return out;
  }
  // The advanced syntax is precise but intermittently returns nothing; the plain query is the fallback.
  for (const query of [`artist:"${seed.a}" track:"${seed.t}"`, `${seed.a} ${seed.t}`]) {
    const res = await deezer<{ data: DzSearchItem[] }>(
      `/search?q=${encodeURIComponent(query)}&limit=50`,
    );
    const best = pickResult(seed, res.data);
    if (best !== null) return [await deezer<DzTrack>(`/track/${best.id}`)];
  }
  return [];
}

function pickResult(seed: TitleSeed, data: DzSearchItem[]): DzSearchItem | null {
  const wantArtist = normalize(seed.a);
  const wantTitle = normTitle(seed.t);
  const allowed = versionWords(`${seed.t} ${seed.must ?? ""}`);
  const ok = data.filter((d) => {
    const artist = normalize(d.artist.name);
    if (!artist.includes(wantArtist) && !wantArtist.includes(artist)) return false;
    if (!normalize(d.title).includes(normalize(seed.t)) && !normTitle(d.title).includes(wantTitle))
      return false;
    if (seed.must && !normalize(d.title).includes(normalize(seed.must))) return false;
    if (seed.album && !normalize(d.album.title).includes(normalize(seed.album))) return false;
    // Remaster labels are noise for identity; any other version word must be asked for.
    const extra = versionWords(d.title).filter(
      (w) => !allowed.includes(w) && w !== "remaster" && w !== "remastered",
    );
    // A `must` names the version wanted, which may carry more version words ("Radio Edit").
    if (seed.must === undefined && extra.length > 0) return false;
    return true;
  });
  if (ok.length === 0) return null;
  // Exact normalized title first, then Deezer popularity.
  const exact = ok.filter((d) => normTitle(d.title) === wantTitle);
  const pool = seed.must || seed.album || exact.length === 0 ? ok : exact;
  return pool.reduce((a, b) => (b.rank > a.rank ? b : a));
}

const ENTITIES: Record<string, string> = { amp: "&", quot: '"', "#039": "'", lt: "<", gt: ">" };

/** Deezer HTML-escapes some contributor names ("Bob Marley &amp; The Wailers"). */
function unescapeHtml(s: string): string {
  return s.replace(/&(amp|quot|#039|lt|gt);/g, (m, e: string) => ENTITIES[e] ?? m);
}

function toTarget(t: DzTrack): MatchTarget {
  const contributors = (t.contributors ?? []).map((c) => ({ ...c, name: unescapeHtml(c.name) }));
  const main = contributors.filter((c) => c.role === "Main").map((c) => c.name);
  const featured = contributors.filter((c) => c.role !== "Main").map((c) => c.name);
  const artists = [...(main.length > 0 ? main : [unescapeHtml(t.artist.name)]), ...featured];
  return {
    title: unescapeHtml(t.title),
    artists: [...new Set(artists)],
    album: unescapeHtml(t.album.title),
    durationMs: t.duration * 1000,
    isrc: t.isrc ?? null,
  };
}

async function recordTargets(only: string[] | undefined): Promise<RecordedTarget[]> {
  // Re-recording some groups keeps the other groups' cached targets.
  const cached = only !== undefined && (await Bun.file(CACHE).exists()) ? await readCache() : [];
  const out = cached.filter((t) => !only?.includes(t.group));
  const seen = new Set<number>(out.map((t) => t.deezerId));
  for (const [group, seeds] of Object.entries(SEEDS)) {
    if (only !== undefined && !only.includes(group)) continue;
    for (const seed of seeds) {
      const label = JSON.stringify(seed);
      const tracks = await resolveSeed(seed).catch((e: unknown) => {
        console.error(`! ${label}: ${String(e)}`);
        return [];
      });
      if (tracks.length === 0) console.error(`- no Deezer match: ${label}`);
      for (const t of tracks) {
        if (seen.has(t.id)) continue;
        seen.add(t.id);
        const target = toTarget(t);
        const tags = "tags" in seed && seed.tags !== undefined ? seed.tags : [];
        out.push({ group, tags: [group, ...tags], deezerId: t.id, target });
        console.error(`+ [${group}] ${target.artists.join(", ")} — ${target.title}`);
      }
    }
  }
  await Bun.write(CACHE, JSON.stringify(out, null, 1));
  return out;
}

/**
 * Long-tail tracks (low Deezer rank) found by plain word searches: YTM often lacks the exact recording, which is where
 * the matcher must answer "no match".
 */
const OBSCURE_WORDS = [
  "lantern",
  "harbor",
  "midnight train",
  "paper boats",
  "quiet river",
  "glass garden",
  "winter letters",
  "copper sky",
  "slow motion",
  "salt and honey",
  "northern lights",
  "empty rooms",
  "velvet",
  "lighthouse",
  "wildflower",
  "afterglow",
  "nostalgia",
  "porcelain",
  "satellites",
  "echoes",
  "kaleidoscope",
  "thunderstorm",
  "fireflies",
  "daydream",
  "borderline",
  "orbit",
  "nomad",
  "riverbank",
  "carousel",
  "moonlight drive",
];
const OBSCURE_RANK = { min: 2_000, max: 60_000 } as const;

async function recordObscure(existing: RecordedTarget[]): Promise<RecordedTarget[]> {
  const seen = new Set(existing.map((t) => t.deezerId));
  const out = [...existing];
  for (const word of OBSCURE_WORDS) {
    const res = await deezer<{ data: DzSearchItem[] }>(
      `/search?q=${encodeURIComponent(word)}&limit=100`,
    );
    const pick = res.data.find(
      (d) =>
        d.rank >= OBSCURE_RANK.min &&
        d.rank <= OBSCURE_RANK.max &&
        !seen.has(d.id) &&
        versionWords(d.title).length === 0,
    );
    if (pick === undefined) continue;
    seen.add(pick.id);
    const target = toTarget(await deezer<DzTrack>(`/track/${pick.id}`));
    out.push({ group: "obscure", tags: ["obscure"], deezerId: pick.id, target });
    console.error(`+ [obscure] ${target.artists.join(", ")} — ${target.title}`);
  }
  await Bun.write(CACHE, JSON.stringify(out, null, 1));
  return out;
}

interface GoldenCase {
  id: string;
  tags: string[];
  target: MatchTarget;
  candidates: ProviderTrack[];
  expected: string | null;
  acceptable?: string[];
  note?: string;
}

/** Writing systems other than Latin in a case's target or its labeled matches, as tags (see `retag`). */
const SCRIPTS: Record<string, RegExp> = {
  // Han alone can't tell Chinese from kanji-only Japanese titles.
  kana: /[\p{Script=Hiragana}\p{Script=Katakana}]/u,
  han: /\p{Script=Han}/u,
  hangul: /\p{Script=Hangul}/u,
  cyrillic: /\p{Script=Cyrillic}/u,
  arabic: /\p{Script=Arabic}/u,
  hebrew: /\p{Script=Hebrew}/u,
  devanagari: /\p{Script=Devanagari}/u,
  thai: /\p{Script=Thai}/u,
  greek: /\p{Script=Greek}/u,
  tamil: /\p{Script=Tamil}/u,
  gurmukhi: /\p{Script=Gurmukhi}/u,
};

function scriptTags(texts: string[]): string[] {
  const all = texts.join(" ");
  return Object.keys(SCRIPTS).filter((k) => SCRIPTS[k]!.test(all));
}

/** Fixture size: art URLs are irrelevant to matching. */
function strip(t: ProviderTrack): ProviderTrack {
  const { artUrl: _art, ...rest } = t;
  if (rest.album === undefined) return rest;
  const { artUrl: _albumArt, ...album } = rest.album;
  return { ...rest, album };
}

async function recordCandidates(
  targets: RecordedTarget[],
  only: string[] | undefined,
): Promise<void> {
  const client = createYtMusicClient();
  const groups: Record<string, GoldenCase[]> = {};
  for (const rt of targets) {
    if (only !== undefined && !only.includes(rt.group)) continue;
    const id = `dz${rt.deezerId}`;
    const query = candidateQuery(rt.target);
    const pool: ProviderTrack[] = [];
    const add = (ts: ProviderTrack[]): void => {
      for (const t of ts) if (!pool.some((p) => p.id === t.id)) pool.push(strip(t));
    };
    try {
      if (rt.target.isrc) {
        await throttle();
        add(await client.searchTracks(rt.target.isrc, "song", 5));
      }
      for (const filter of ["song", "video"] as const) {
        await throttle();
        add(await client.searchTracks(query, filter, filter === "song" ? 5 : 3));
      }
    } catch (e) {
      console.error(`! ${id} ${query}: ${String(e)}`);
      continue;
    }
    (groups[rt.group] ??= []).push({
      id,
      tags: rt.tags,
      target: rt.target,
      candidates: pool,
      expected: "UNLABELED",
    });
    console.error(`+ ${id} ${query}: ${pool.length}`);
  }
  await mkdir(OUT_DIR, { recursive: true });
  for (const [group, cases] of Object.entries(groups)) {
    const file = Bun.file(new URL(`${group}.json`, OUT_DIR));
    const old: Record<string, GoldenCase> = {};
    if (await file.exists()) {
      // Written by this script; the golden test validates the schema.
      const fixture: { cases: GoldenCase[] } = await file.json();
      for (const c of fixture.cases) old[c.id] = c;
    }
    const merged = cases.map((c) => {
      const prev = old[c.id];
      const same =
        prev !== undefined &&
        prev.candidates.map((p) => p.id).join() === c.candidates.map((p) => p.id).join();
      if (!same) return c;
      return {
        ...c,
        tags: prev.tags,
        expected: prev.expected,
        acceptable: prev.acceptable,
        note: prev.note,
      };
    });
    await writeFixture(file.name!, { schema: 1, cases: merged });
  }
}

/** Writes a fixture in the repo's `bun fmt` style, so re-recording only diffs real changes. */
async function writeFixture(path: string, fixture: { schema: 1; cases: GoldenCase[] }) {
  await Bun.write(path, JSON.stringify(fixture));
  await Bun.$`bun fmt ${path}`.quiet();
}

/** Recomputes every fixture's script tags from its target and labeled matches (run after labeling). */
async function retag(): Promise<void> {
  const glob = new Bun.Glob("*.json");
  for (const name of glob.scanSync(OUT_DIR.pathname)) {
    if (name === "baseline.json") continue;
    const file = Bun.file(new URL(name, OUT_DIR));
    // Written by this script; the golden test validates the schema.
    const fixture: { schema: 1; cases: GoldenCase[] } = await file.json();
    for (const c of fixture.cases) {
      const correct = [c.expected, ...(c.acceptable ?? [])];
      const texts = [c.target.title, ...c.target.artists];
      for (const t of c.candidates) {
        if (correct.includes(t.id)) texts.push(t.title, ...t.artists.map((a) => a.name));
      }
      const scripts = scriptTags(texts);
      c.tags = [...c.tags.filter((t) => SCRIPTS[t] === undefined), ...scripts];
    }
    await writeFixture(file.name!, fixture);
  }
}

const mode = process.argv[2] ?? "all";
/** Optional comma-separated groups to (re-)record; others are left alone. */
const only = process.argv[3]?.split(",");

/** The cache is written by this script. */
async function readCache(): Promise<RecordedTarget[]> {
  const cached: RecordedTarget[] = await Bun.file(CACHE).json();
  return cached;
}

if (mode === "targets" || mode === "all") {
  const targets = await recordTargets(only);
  const withObscure =
    only === undefined || only.includes("obscure") ? await recordObscure(targets) : targets;
  if (mode === "all") await recordCandidates(withObscure, only);
} else if (mode === "retag") {
  await retag();
} else if (mode === "obscure") {
  await recordObscure(await readCache());
} else if (mode === "candidates") {
  await recordCandidates(await readCache(), only);
} else {
  console.error(
    "usage: bun scripts/record-matcher-fixtures.ts [targets|obscure|candidates|retag|all] [group,group…]",
  );
  process.exit(2);
}
