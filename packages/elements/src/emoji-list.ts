// The emoji the emoji menu offers. Loaded with a dynamic import when the menu is first used.
// Molat's own table: one emoji a line, then its name, then more words it is found by. "=word" is
// a second name, which also works written in full (":+1:"). Common emoji come first in each group.

export interface Emoji {
  /** The characters inserted: one emoji, however many code points it takes. */
  readonly text: string;
  /** What it is called between colons, as in ":smile:". Lower case, words joined with "_". */
  readonly name: string;
  readonly otherNames: readonly string[];
  readonly keywords: readonly string[];
}

const table = `
😄 smile happy joy grin laugh pleased
😂 joy laugh tears lol haha funny
🤣 rofl laugh floor lol haha
😊 blush happy smile pleased warm
🙂 slight_smile happy fine ok
😀 grinning happy smile face
😃 smiley happy joy face
😁 grin smile teeth beaming
😆 laughing haha satisfied squint
😅 sweat_smile relief nervous phew
😉 wink flirt joke
😍 heart_eyes love crush adore
🥰 smiling_hearts love adore affection
😘 kissing_heart love
😋 yum tasty delicious food tongue
😛 stuck_out_tongue silly playful
😜 winking_tongue silly crazy joke
🤪 zany crazy goofy wild
😝 squinting_tongue silly prank
🤑 money_face rich dollar
🤗 hugs welcome thanks
🤭 hand_over_mouth oops giggle secret
🤫 shushing quiet silence secret
🤔 thinking hmm wonder consider
🤐 zipper_mouth silence secret sealed
🤨 raised_eyebrow doubt skeptical suspicious
😐 neutral_face meh blank
😑 expressionless blank meh
😶 no_mouth silent speechless
😏 smirk smug sly
😒 unamused bored annoyed side eye
🙄 roll_eyes annoyed whatever eyeroll
😬 grimacing awkward nervous yikes
🤥 lying lie pinocchio
😌 relieved calm peace content
😔 pensive sad down thoughtful
😪 sleepy tired
🤤 drooling hungry want
😴 sleeping tired zzz bored
😷 mask sick ill doctor
🤒 thermometer_face sick fever ill
🤕 head_bandage hurt injured
🤢 nauseated sick gross disgust
🤮 vomiting sick throw up gross
🤧 sneezing sick cold tissue allergy
🥵 hot_face heat sweating summer
🥶 cold_face freezing ice winter
🥴 woozy dizzy drunk tipsy
😵 dizzy_face knocked out
🤯 mind_blown exploding head shocked wow
🤠 cowboy hat western
🥳 partying_face celebrate birthday hooray
🥸 disguised glasses incognito
😎 sunglasses cool confident
🤓 nerd geek smart glasses
🧐 monocle inspect curious fancy
😕 confused puzzled unsure
😟 worried concern anxious
☹️ frowning sad unhappy
😮 open_mouth surprised wow oh
😲 astonished shocked amazed gasp
😳 flushed embarrassed shy
🥺 pleading please puppy eyes beg
🥹 holding_back_tears grateful touched proud
😨 fearful scared afraid
😰 anxious_sweat nervous worried cold
😢 cry sad tear upset
😭 sob cry sad bawling tears
😱 scream scared shocked horror
😞 disappointed sad let down
🥱 yawning tired bored sleepy
😤 triumph huff proud steam
😡 rage angry mad furious pout
😠 angry mad annoyed
🤬 swearing cursing angry symbols
😈 smiling_imp devil evil mischief
💀 skull dead death dying
☠️ skull_crossbones danger poison pirate
💩 poop
🤡 clown circus joke
👻 ghost halloween boo spooky
👽 alien ufo space
🤖 robot bot machine ai agent
🫠 melting heat dread embarrassed
🫡 salute respect yes sir
🫣 peeking scared shy
😺 smiley_cat happy
😻 heart_eyes_cat love
😼 smirk_cat
🙈 see_no_evil monkey shy blind
👍 thumbsup =+1 =thumbs_up like yes approve good agree ok
👎 thumbsdown =-1 =thumbs_down dislike no bad disagree
👌 ok_hand perfect fine good
🙏 pray please thanks thank you hope folded hands
👏 clap applause bravo congrats well done
🙌 raised_hands hooray celebrate praise
👋 wave hello hi bye goodbye
🤝 handshake deal agreement partner
💪 muscle strong flex strength workout
👀 eyes look see watching
🤷 shrug dunno whatever idk
🤦 facepalm frustrated disbelief
🙋 raising_hand question volunteer me
🙅 no_good stop forbidden
🙇 bow sorry thanks respect
💁 tipping_hand information help
🤞 crossed_fingers luck hope
✌️ v peace victory two
🤟 love_you_gesture hand
🤘 metal rock horns
🤙 call_me hang loose shaka
👈 point_left finger
👉 point_right finger
👆 point_up_2 finger above
👇 point_down finger below
☝️ point_up one finger attention
🫵 point_at_you finger
✋ raised_hand stop high five =hand
👊 facepunch fist bump =punch
✊ fist power solidarity
🫶 heart_hands love
🫰 finger_heart love snap money
🤌 pinched_fingers italian
✍️ writing_hand write author pen
🤳 selfie phone camera
💅 nail_care polish beauty
👂 ear hear listen
🧠 brain smart mind think
🦴 bone
👁️ eye look see
👅 tongue taste
🫦 biting_lip nervous flirt
👶 baby child infant
👦 boy child
👧 girl child
🧑 person adult human
👨 man male
👩 woman female
👴 old_man grandpa
👵 old_woman grandma
👮 police officer cop
🕵️ detective spy investigate
👷 construction_worker builder
🤴 prince royal
👸 princess royal
👼 angel baby
🎅 santa christmas
🦸 superhero hero
🧛 vampire dracula halloween
🧟 zombie undead halloween
💇 haircut barber
🏃 running hurry exercise
💃 dancer party
🧘 meditation yoga calm zen
👫 couple man woman
💑 couple_with_heart love
👪 family parents
🧑‍💻 technologist programmer developer coder laptop =developer
🧑‍🎨 artist painter designer
🧑‍🏫 teacher school professor
🧑‍🎓 student graduate school
🧑‍⚕️ health_worker doctor nurse
🧑‍🔬 scientist lab research
🧑‍🚀 astronaut space rocket
🧑‍🍳 cook chef kitchen
🧑‍✈️ pilot plane
👥 busts_in_silhouette users people group team
🫂 people_hugging comfort
❤️ heart love red like
🧡 orange_heart love
💛 yellow_heart love
💚 green_heart love
💙 blue_heart love
💜 purple_heart love
🖤 black_heart love dark
🤍 white_heart love
🤎 brown_heart love
🩷 pink_heart love
💔 broken_heart sad breakup
❤️‍🔥 heart_on_fire love passion
❤️‍🩹 mending_heart healing recover
💕 two_hearts love
💋 kiss lips
💯 100 hundred perfect score full
💥 boom explosion bang collision
💦 sweat_drops water splash
💨 dash wind fast smoke
💬 speech_balloon comment chat message talk
💭 thought_balloon think idea
💤 zzz sleep tired
🎉 tada party celebrate congratulations hooray launch =party
🎊 confetti_ball party celebrate
✨ sparkles new shiny magic clean ai
🔥 fire hot lit flame burn
⭐ star favorite favourite
🌟 star2 glowing shine
🚀 rocket launch ship space fast
✅ white_check_mark done yes complete tick =check
✔️ heavy_check_mark done yes tick
☑️ ballot_box_with_check done tick
❌ x no wrong cancel delete cross
⚠️ warning alert caution careful
❗ exclamation important attention
❓ question what help
‼️ bangbang important
⁉️ interrobang what
💡 bulb idea light tip
📌 pushpin pin important location
📍 round_pushpin location place map
🚨 rotating_light alert emergency siren urgent
🚧 construction wip progress work
🛑 stop_sign halt
⛔ no_entry forbidden stop
🚫 no_entry_sign forbidden ban blocked
♻️ recycle environment refactor
➕ heavy_plus_sign add
➖ heavy_minus_sign subtract
➗ heavy_division_sign divide
✖️ heavy_multiplication_x times multiply
♾️ infinity forever
💱 currency_exchange money
™️ tm trademark
©️ copyright
®️ registered
🔄 arrows_counterclockwise refresh sync reload
▶️ arrow_forward play start
⏸️ pause
⏩ fast_forward speed
⏪ rewind back
➡️ arrow_right next east
⬅️ arrow_left back west
⬆️ arrow_up north
⬇️ arrow_down south
↗️ arrow_upper_right
↘️ arrow_lower_right
↙️ arrow_lower_left
↖️ arrow_upper_left
🔜 soon arrow
🆕 new badge
🆗 ok badge
🆒 cool badge
🆘 sos help emergency
ℹ️ information_source
🔴 red_circle
🟠 orange_circle
🟡 yellow_circle
🟢 green_circle
🔵 blue_circle
🟣 purple_circle
🟤 brown_circle
⚫ black_circle
⚪ white_circle
🟥 red_square
🟨 yellow_square
🟩 green_square
🟦 blue_square
⬛ black_large_square
⬜ white_large_square
0️⃣ zero number
1️⃣ one number
2️⃣ two number
3️⃣ three number
4️⃣ four number
5️⃣ five number
6️⃣ six number
7️⃣ seven number
8️⃣ eight number
9️⃣ nine number
♿ wheelchair accessible disability
☢️ radioactive nuclear
🐶 dog puppy pet animal
🐱 cat kitten pet animal
🐭 mouse animal
🐹 hamster pet animal
🐰 rabbit bunny animal
🦊 fox animal
🐻 bear animal
🐼 panda_face =panda animal
🐻‍❄️ polar_bear animal arctic
🐨 koala animal
🐯 tiger animal
🦁 lion animal
🐮 cow animal
🐷 pig animal
🐸 frog animal
🐵 monkey_face animal
🐒 monkey animal
🐔 chicken animal hen
🐧 penguin animal bird
🐦 bird animal
🐤 baby_chick bird
🦆 duck bird
🦅 eagle bird
🦉 owl bird wise night
🦇 bat halloween
🐺 wolf animal
🐴 horse animal
🦄 unicorn magic
🐝 bee honey insect =honeybee
🐛 bug insect caterpillar defect
🦋 butterfly insect pretty
🐌 snail slow
🐞 lady_beetle ladybug insect
🐜 ant insect
🕷️ spider insect
🦂 scorpion
🐢 turtle slow animal
🐍 snake python animal
🦖 t-rex dinosaur
🐙 octopus sea
🦐 shrimp sea
🦀 crab sea rust
🐠 tropical_fish sea
🐟 fish sea
🐬 dolphin sea
🐳 whale sea docker
🦈 shark sea
🦭 seal
🐘 elephant animal
🦒 giraffe animal
🦘 kangaroo animal
🐑 sheep animal
🦌 deer animal
🦜 parrot bird
🕊️ dove peace bird
🦝 raccoon animal
🦥 sloth slow lazy animal
🐀 rat animal
🦔 hedgehog animal
🐾 paw_prints feet pet =feet
🐉 dragon fantasy
🌵 cactus desert plant
🎄 christmas_tree xmas
🌲 evergreen_tree nature
🌴 palm_tree beach holiday
🌱 seedling plant grow sprout
🌿 herb plant leaf
🍀 four_leaf_clover luck
🪴 potted_plant house
🍂 fallen_leaf autumn
🍁 maple_leaf autumn canada
🍄 mushroom fungus
💐 bouquet flowers
🌷 tulip flower spring
🌹 rose flower love
🌸 cherry_blossom flower spring
🌻 sunflower flower summer
☀️ sunny weather =sun
🌙 crescent_moon night =moon
🌕 full_moon
🌎 earth_americas world globe planet
⚡ zap lightning fast electric power
🌪️ tornado storm
🌈 rainbow pride colour color
⛅ partly_sunny cloud weather
☁️ cloud weather
🌧️ rain cloud weather
❄️ snowflake cold winter
⛄ snowman winter
💧 droplet water
☔ umbrella rain weather
🌊 ocean wave water sea
🍎 apple fruit red
🍐 pear fruit
🍊 tangerine orange fruit =orange
🍋 lemon fruit sour
🍌 banana fruit
🍉 watermelon fruit summer
🍇 grapes fruit
🍓 strawberry fruit
🫐 blueberries fruit
🍒 cherries fruit
🍑 peach fruit
🍍 pineapple fruit
🥥 coconut fruit
🍅 tomato vegetable
🥑 avocado
🥦 broccoli vegetable
🥒 cucumber vegetable
🌶️ hot_pepper spicy chili
🌽 corn vegetable
🥕 carrot vegetable
🥔 potato
🥐 croissant breakfast france
🍞 bread toast
🥨 pretzel
🧀 cheese
🥚 egg
🍳 cooking egg breakfast fried
🧈 butter
🥞 pancakes breakfast
🥓 bacon breakfast
🍗 poultry_leg chicken
🌭 hotdog
🍔 hamburger burger food
🍟 fries chips food
🍕 pizza food slice
🥪 sandwich lunch
🌮 taco mexican
🌯 burrito mexican
🥗 green_salad healthy =salad
🍝 spaghetti pasta italian
🍜 ramen noodles soup
🍛 curry rice
🍣 sushi japanese
🥟 dumpling
🍚 rice
🍦 icecream dessert cone
🧁 cupcake dessert
🍰 cake dessert slice
🎂 birthday cake party
🍭 lollipop candy sweet
🍫 chocolate_bar sweet
🍿 popcorn movie
🍩 doughnut dessert =donut
🍪 cookie dessert biscuit
🍯 honey_pot
🥛 milk_glass
☕ coffee tea drink break hot
🍵 tea drink green
🥤 cup_with_straw drink soda
🧋 bubble_tea boba
🍺 beer drink pub
🍻 beers cheers drink
🥂 clinking_glasses cheers champagne celebrate
🍷 wine_glass drink
🍸 cocktail drink
🍹 tropical_drink holiday
🍾 champagne celebrate bottle
🍴 fork_and_knife eat
🥢 chopsticks
⚽ soccer football sport ball
🏀 basketball sport ball
🏈 football american sport
⚾ baseball sport ball
🎾 tennis sport
🏐 volleyball sport
🎱 8ball pool billiards
🏓 ping_pong table tennis
🏸 badminton
⛳ golf hole
🪁 kite
🎣 fishing_pole
🛹 skateboard
🎿 ski winter
🏋️ weight_lifting gym workout
🏄 surfer
🏊 swimmer
🚴 bicyclist bike cycling
🏆 trophy win award champion
🥇 first_place gold medal winner
🥈 second_place silver medal
🥉 third_place bronze medal
🎫 ticket event
🎭 performing_arts theatre drama
🎨 art paint design palette
🎬 clapper film movie action
🎤 microphone sing karaoke
🎧 headphones music listen
🎵 musical_note
🎶 notes music
🎹 musical_keyboard piano
🥁 drum music
🎺 trumpet music
🎸 guitar music rock
🎲 game_die dice random chance
🎯 dart target goal bullseye
🎳 bowling
🎮 video_game controller play
🧩 jigsaw puzzle piece
🚗 car red_car auto drive
🚌 bus transport
🏎️ racing_car fast
🚑 ambulance emergency
🚒 fire_engine
🚚 truck delivery shipping
🚲 bike bicycle cycle
🏍️ motorcycle
🚄 bullettrain_side train
🚆 train transport
🚇 metro subway underground
✈️ airplane plane flight travel =plane
🛸 flying_saucer ufo alien
🚁 helicopter
⛵ sailboat boat
🚢 ship boat deploy
⚓ anchor ship
🚥 traffic_light
🗺️ world_map travel
🏖️ beach holiday sea vacation
🏝️ desert_island holiday
⛰️ mountain
🏠 house home
🏗️ building_construction crane
🏭 factory industry
🏢 office building work
🏥 hospital
🏦 bank money
🏨 hotel
🏫 school education
💒 wedding
⛪ church
🌅 sunrise morning
🌠 stars shooting wish
🎆 fireworks celebrate
🌃 night_with_stars city
⌚ watch time
📱 iphone phone mobile smartphone =phone
💻 computer laptop work code =laptop
⌨️ keyboard type
🖥️ desktop_computer screen
🖨️ printer
💾 floppy_disk save
📷 camera photo
🎥 movie_camera film
📞 telephone_receiver call
📺 tv television
🧭 compass direction
⏰ alarm_clock time wake
⌛ hourglass time done
🔋 battery power
🔌 electric_plug power
🕯️ candle
💸 money_with_wings spend
💵 dollar money cash
💰 moneybag rich
💳 credit_card pay
💎 gem diamond jewel ruby
⚖️ balance_scale law justice
🧰 toolbox tools
🔧 wrench tool fix
🛠️ hammer_and_wrench tools build settings =tools
⚙️ gear settings config
🧱 bricks wall
🧲 magnet
🔫 gun water pistol
💣 bomb
🛡️ shield security protect
🔮 crystal_ball future predict
🔭 telescope space
🔬 microscope science
🩹 adhesive_bandage fix hotfix
🩺 stethoscope doctor
💊 pill medicine
💉 syringe vaccine
🧬 dna genetics
🧪 test_tube science experiment
🌡️ thermometer temperature
🚽 toilet
🚿 shower
🧼 soap wash
🔑 key password access
🚪 door
🪑 chair
🛏️ bed sleep
🧸 teddy_bear toy
🛍️ shopping bags =shopping_bags
🛒 shopping_cart buy
🎁 gift present birthday
🎈 balloon party
✉️ envelope email mail letter =email
📧 e-mail
📦 package box parcel release ship
🏷️ label tag price
📄 page_facing_up document file
🧾 receipt
📊 bar_chart graph stats
📈 chart_with_upwards_trend growth graph
📉 chart_with_downwards_trend graph
📆 calendar date
📅 date calendar
🗑️ wastebasket trash delete bin =trash
📋 clipboard list copy
📁 file_folder
📰 newspaper
📚 books library study read
📖 book read open
🔖 bookmark save
🔗 link url chain
📎 paperclip attach
✂️ scissors cut
🖊️ pen write
📝 memo note write pencil edit =note
✏️ pencil2 write edit =pencil
🔍 mag search find
🔒 lock security private
🔓 unlock open
👓 eyeglasses glasses
👔 necktie shirt
👕 shirt tshirt
👖 jeans
👗 dress
👟 athletic_shoe sneaker
👑 crown king queen
🎩 tophat magic
🎓 mortar_board graduation education
💍 ring wedding engagement
💼 briefcase work job
🔇 mute silent
🔊 loud_sound volume
📢 loudspeaker announcement
📣 mega announcement cheer
🔔 bell notification
🚩 triangular_flag_on_post
🏁 checkered_flag finish race
🏴 black_flag
🏳️ white_flag surrender
🏳️‍🌈 rainbow_flag pride
🏳️‍⚧️ transgender_flag pride
🏴‍☠️ pirate_flag
🇪🇺 flag_european_union
🇺🇳 flag_united_nations
🏴󠁧󠁢󠁥󠁮󠁧󠁿 flag_england
🏴󠁧󠁢󠁳󠁣󠁴󠁿 flag_scotland
🏴󠁧󠁢󠁷󠁬󠁳󠁿 flag_wales
`;

/** Regions with a flag, by ISO 3166-1 code. Their names come from the browser. */
const flagRegions =
  "AD AE AF AG AI AL AM AO AR AT AU AW AZ BA BB BD BE BF BG BH BI BJ BM BN BO BR BS BT BW BY BZ CA CD CF CG CH CI CK CL CM CN CO CR CU CV CW CY CZ DE DJ DK DM DO DZ EC EE EG ER ES ET FI FJ FK FM FO FR GA GB GD GE GG GH GI GL GM GN GQ GR GT GU GW GY HK HN HR HT HU ID IE IL IM IN IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MG MH MK ML MM MN MO MR MS MT MU MV MW MX MY MZ NA NC NE NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PR PS PT PW PY QA RO RS RU RW SA SB SC SD SE SG SI SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TG TH TJ TL TM TN TO TR TT TV TW TZ UA UG US UY UZ VA VC VE VG VI VN VU WS XK YE ZA ZM ZW";

/** Two letters as the pair of regional indicators that shows as a flag. */
function flagOf(region: string): string {
  return String.fromCodePoint(...[...region].map((letter) => 0x1f1e6 + letter.charCodeAt(0) - 65));
}

/** A region's English name as an emoji name: "Côte d’Ivoire" is "cote_divoire". */
function regionName(name: string): string {
  return name.normalize("NFD").replace(/[\p{M}'’.]/gu, "").replace(/&/g, "and").toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}

function flags(): Emoji[] {
  const names = new Intl.DisplayNames(["en"], { type: "region" });
  return flagRegions.split(" ").map((region) => {
    const name = regionName(names.of(region) ?? region);
    // People write UK, whose code is GB.
    const codes = region === "GB" ? ["gb", "uk"] : [region.toLowerCase()];
    return { text: flagOf(region), name: `flag_${name}`, otherNames: codes.map((code) => `flag_${code}`), keywords: [...codes, ...name.split("_")] };
  });
}

function readLine(line: string): Emoji {
  const [text, name, ...words] = line.split(" ") as [string, string, ...string[]];
  return {
    text,
    name,
    otherNames: words.filter((word) => word.startsWith("=")).map((word) => word.slice(1)),
    keywords: words.filter((word) => !word.startsWith("=")),
  };
}

/** Every emoji offered, common ones first in each group. */
export const emojiList: readonly Emoji[] = [...table.trim().split("\n").map(readLine), ...flags()];

/** Shown before anything is typed. */
const popularNames = ["thumbsup", "heart", "joy", "smile", "tada", "fire", "pray", "eyes", "rocket", "white_check_mark", "clap", "thinking", "sparkles", "100", "wave", "sob", "raised_hands", "bulb", "warning", "x"];

const byName = new Map<string, Emoji>();
for (const emoji of emojiList) for (const name of [emoji.name, ...emoji.otherNames]) if (!byName.has(name)) byName.set(name, emoji);

const popular = popularNames.map((name) => byName.get(name)!);

/** The emoji with exactly this name, as written between two colons. */
export function emojiNamed(name: string): Emoji | undefined {
  return byName.get(name.toLowerCase());
}

const isPopular = new Set(popular);

/** How well an emoji fits what was typed; 0 is not at all. A popular one goes before others that fit as well. */
function fit(emoji: Emoji, query: string): number {
  let best = 0;
  for (const name of [emoji.name, ...emoji.otherNames]) {
    if (name === query) return 6;
    if (name.startsWith(query)) best = Math.max(best, 5);
    else if (name.endsWith(`_${query}`)) best = Math.max(best, 4.25);
    else if (name.includes(`_${query}`)) best = Math.max(best, 3);
  }
  for (const word of emoji.keywords) {
    if (word === query) best = Math.max(best, 4);
    else if (word.startsWith(query)) best = Math.max(best, 2);
  }
  return best > 0 && isPopular.has(emoji) ? best + 0.5 : best;
}

/** The emoji to offer for what was typed after the colon, best first; the popular ones when nothing was. */
export function findEmoji(query: string, limit: number): readonly Emoji[] {
  const wanted = query.toLowerCase();
  if (wanted === "") return popular.slice(0, limit);
  return emojiList
    .map((emoji) => ({ emoji, score: fit(emoji, wanted) }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map(({ emoji }) => emoji);
}
