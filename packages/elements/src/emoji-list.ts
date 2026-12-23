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
😘 kissing_heart kiss love
😗 kissing kiss
😙 kissing_smile kiss
😚 kissing_closed_eyes kiss
😋 yum tasty delicious food tongue
😛 stuck_out_tongue silly playful
😜 winking_tongue silly crazy joke
🤪 zany crazy goofy wild
😝 squinting_tongue silly prank
🤑 money_face rich dollar
🤗 hugs hug welcome thanks
🤭 hand_over_mouth oops giggle secret
🤫 shushing quiet silence secret
🤔 thinking think hmm wonder consider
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
😴 sleeping sleep tired zzz bored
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
🥳 partying_face party celebrate birthday hooray
🥸 disguised glasses incognito
😎 sunglasses cool confident
🤓 nerd geek smart glasses
🧐 monocle inspect curious fancy
😕 confused puzzled unsure
😟 worried concern anxious
🙁 slightly_frowning sad down
☹️ frowning sad unhappy
😮 open_mouth surprised wow oh
😯 hushed surprised quiet
😲 astonished shocked amazed gasp
😳 flushed embarrassed shy
🥺 pleading please puppy eyes beg
🥹 holding_back_tears grateful touched proud
😦 frowning_open sad surprised
😧 anguished shocked pain
😨 fearful scared afraid
😰 anxious_sweat nervous worried cold
😥 sad_relieved phew disappointed
😢 cry sad tear upset
😭 sob cry sad bawling tears
😱 scream scared shocked horror
😖 confounded frustrated
😣 persevere struggling
😞 disappointed sad let down
😓 downcast_sweat tired hard work
😩 weary tired fed up
😫 tired_face exhausted
🥱 yawning tired bored sleepy
😤 triumph huff proud steam
😡 rage angry mad furious pout
😠 angry mad annoyed
🤬 swearing cursing angry symbols
😈 smiling_imp devil evil mischief
👿 imp devil angry evil
💀 skull dead death dying
☠️ skull_crossbones danger poison pirate
💩 poop
🤡 clown circus joke
👹 ogre monster japanese
👺 goblin monster japanese
👻 ghost halloween boo spooky
👽 alien ufo space
👾 space_invader game monster arcade
🤖 robot bot machine ai agent
🫠 melting heat dread embarrassed
🫡 salute respect yes sir
🫢 gasping_hand shocked surprise
🫣 peeking scared shy
🫤 diagonal_mouth unsure meh
🫥 dotted_face invisible hidden
🫨 shaking_face shock earthquake
😺 smiley_cat happy
😸 smile_cat grin
😹 joy_cat laugh tears
😻 heart_eyes_cat love
😼 smirk_cat
😽 kissing_cat kiss
🙀 scream_cat shocked weary
😿 crying_cat sad
😾 pouting_cat angry
🙈 see_no_evil monkey shy blind
🙉 hear_no_evil monkey deaf
🙊 speak_no_evil monkey secret quiet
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
🙆 ok_person fine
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
🤚 raised_back_of_hand
🖐️ hand_splayed five
🖖 vulcan spock star trek
👊 facepunch fist bump =punch
✊ fist power solidarity
🤛 fist_left bump
🤜 fist_right bump
🤲 palms_up together pray offer
👐 open_hands hug jazz
🫶 heart_hands love
🫰 finger_heart love snap money
🤏 pinching small tiny little
🤌 pinched_fingers italian
✍️ writing_hand write author pen
🤳 selfie phone camera
💅 nail_care polish beauty
🦾 mechanical_arm robot strong
🦵 leg kick
🦶 foot kick
👂 ear hear listen
👃 nose smell
🧠 brain smart mind think
🫀 anatomical_heart organ
🫁 lungs breath
🦷 tooth dentist
🦴 bone
👁️ eye look see
👅 tongue taste
👄 lips mouth kiss
🫦 biting_lip nervous flirt
👶 baby child infant
🧒 child kid
👦 boy child
👧 girl child
🧑 person adult human
👨 man male
👩 woman female
🧓 older_person old
👴 old_man grandpa
👵 old_woman grandma
👮 police officer cop
🕵️ detective spy investigate
💂 guard
👷 construction_worker builder
🤴 prince royal
👸 princess royal
🤵 tuxedo wedding groom
👰 veil wedding bride
🤰 pregnant baby
👼 angel baby
🎅 santa christmas
🤶 mrs_claus christmas
🦸 superhero hero
🦹 supervillain villain
🧙 mage wizard witch magic
🧚 fairy magic
🧛 vampire dracula halloween
🧜 merperson mermaid
🧝 elf
🧞 genie wish
🧟 zombie undead halloween
💆 massage relax spa
💇 haircut barber
🚶 walking walk
🧍 standing stand
🧎 kneeling kneel
🏃 running run hurry exercise
💃 dancer dance party
🕺 man_dancing dance disco
👯 dancers party bunny
🧘 meditation yoga calm zen
🧖 sauna steam spa
🧗 climbing climb
🛀 bath tub
🛌 in_bed sleep hotel
👭 two_women couple friends
👫 couple man woman
👬 two_men couple friends
💏 couplekiss love
💑 couple_with_heart love
👪 family parents
👨‍👩‍👧 family_girl parents child
👨‍👩‍👧‍👦 family_children parents kids
🧑‍💻 technologist programmer developer coder laptop =developer
👨‍💻 man_technologist programmer developer coder
👩‍💻 woman_technologist programmer developer coder
🧑‍🎨 artist painter designer
🧑‍🏫 teacher school professor
🧑‍🎓 student graduate school
🧑‍⚕️ health_worker doctor nurse
🧑‍🔬 scientist lab research
🧑‍🚀 astronaut space rocket
🧑‍🚒 firefighter fire
🧑‍🍳 cook chef kitchen
🧑‍🌾 farmer garden
🧑‍🔧 mechanic repair
🧑‍⚖️ judge law
🧑‍✈️ pilot plane
🧑‍🤝‍🧑 people_holding_hands friends
👤 bust_in_silhouette user person profile
👥 busts_in_silhouette users people group team
🗣️ speaking_head talk speak say
🫂 people_hugging hug comfort
👣 footprints steps feet
❤️ heart love red like
🧡 orange_heart love
💛 yellow_heart love
💚 green_heart love
💙 blue_heart love
🩵 light_blue_heart love
💜 purple_heart love
🖤 black_heart love dark
🩶 grey_heart love =gray_heart
🤍 white_heart love
🤎 brown_heart love
🩷 pink_heart love
💔 broken_heart sad breakup
❤️‍🔥 heart_on_fire love passion
❤️‍🩹 mending_heart healing recover
💕 two_hearts love
💞 revolving_hearts love
💓 heartbeat love
💗 heartpulse love growing
💖 sparkling_heart love
💘 cupid love arrow
💝 gift_heart love valentine
💟 heart_decoration
💌 love_letter mail
💋 kiss lips
💯 100 hundred perfect score full
💢 anger mad
💥 boom explosion bang collision
💫 dizzy star
💦 sweat_drops water splash
💨 dash wind fast smoke
🕳️ hole
💬 speech_balloon comment chat message talk
💭 thought_balloon think idea
🗨️ left_speech_bubble comment
🗯️ anger_right angry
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
❎ negative_squared_cross_mark no
⚠️ warning alert caution careful
❗ exclamation important attention
❕ grey_exclamation important
❓ question what help
❔ grey_question what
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
➕ heavy_plus_sign add plus
➖ heavy_minus_sign subtract minus
➗ heavy_division_sign divide
✖️ heavy_multiplication_x times multiply
♾️ infinity forever
💲 heavy_dollar_sign money
💱 currency_exchange money
™️ tm trademark
©️ copyright
®️ registered
〰️ wavy_dash
➰ curly_loop
🔄 arrows_counterclockwise refresh sync reload
🔃 arrows_clockwise refresh reload
🔁 repeat loop again
🔂 repeat_one loop
🔀 twisted_rightwards_arrows shuffle merge
▶️ arrow_forward play start
⏸️ pause
⏹️ stop_button
⏺️ record
⏭️ next_track skip
⏮️ previous_track
⏩ fast_forward speed
⏪ rewind back
⏫ arrow_double_up
⏬ arrow_double_down
◀️ arrow_backward
🔼 arrow_up_small
🔽 arrow_down_small
➡️ arrow_right next east
⬅️ arrow_left back west
⬆️ arrow_up north
⬇️ arrow_down south
↗️ arrow_upper_right
↘️ arrow_lower_right
↙️ arrow_lower_left
↖️ arrow_upper_left
↕️ arrow_up_down
↔️ left_right_arrow
↩️ leftwards_arrow_with_hook return undo reply
↪️ arrow_right_hook forward redo
⤴️ arrow_heading_up
⤵️ arrow_heading_down
🔙 back arrow
🔚 end arrow
🔛 on arrow
🔜 soon arrow
🔝 top arrow
🆕 new badge
🆓 free badge
🆙 up badge
🆗 ok badge
🆒 cool badge
🆘 sos help emergency
🆔 id badge
🆚 vs versus
🅰️ a_button blood
🅱️ b_button blood
🆎 ab_button blood
🅾️ o_button blood
🅿️ parking
ℹ️ information_source info
Ⓜ️ m_button metro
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
🟧 orange_square
🟨 yellow_square
🟩 green_square
🟦 blue_square
🟪 purple_square
🟫 brown_square
⬛ black_large_square
⬜ white_large_square
🔶 large_orange_diamond
🔷 large_blue_diamond
🔸 small_orange_diamond
🔹 small_blue_diamond
🔺 small_red_triangle
🔻 small_red_triangle_down
💠 diamond_shape_with_a_dot
🔘 radio_button
#️⃣ hash number
*️⃣ asterisk star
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
🔟 keycap_ten number
🔢 1234 numbers
🔤 abc letters
🔠 capital_abcd letters
🔡 abcd letters
🔣 symbols characters
♿ wheelchair accessible disability
🚹 mens toilet
🚺 womens toilet
🚻 restroom toilet
🚾 wc toilet
🚭 no_smoking
📵 no_mobile_phones
🔞 underage eighteen
☢️ radioactive nuclear
☣️ biohazard
☮️ peace_symbol
☯️ yin_yang balance
✝️ latin_cross christian
☪️ star_and_crescent islam
🕉️ om hindu
✡️ star_of_david jewish
☸️ wheel_of_dharma buddhist
⚛️ atom science physics react
♈ aries zodiac
♉ taurus zodiac
♊ gemini zodiac
♋ cancer zodiac
♌ leo zodiac
♍ virgo zodiac
♎ libra zodiac
♏ scorpius zodiac
♐ sagittarius zodiac
♑ capricorn zodiac
♒ aquarius zodiac
♓ pisces zodiac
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
🐽 pig_nose
🐸 frog animal
🐵 monkey_face animal
🐒 monkey animal
🦍 gorilla animal
🦧 orangutan animal
🐔 chicken animal hen
🐧 penguin animal bird
🐦 bird animal
🐤 baby_chick bird
🐣 hatching_chick egg
🐥 hatched_chick bird
🦆 duck bird
🦅 eagle bird
🦉 owl bird wise night
🦇 bat halloween
🐺 wolf animal
🐗 boar animal
🐴 horse animal
🦄 unicorn magic
🐝 bee honey insect =honeybee
🪱 worm
🐛 bug insect caterpillar defect
🦋 butterfly insect pretty
🐌 snail slow
🐞 lady_beetle ladybug insect
🐜 ant insect
🪰 fly insect
🪲 beetle insect
🪳 cockroach insect
🦗 cricket insect
🕷️ spider insect
🕸️ spider_web cobweb
🦂 scorpion
🐢 turtle slow animal
🐍 snake python animal
🦎 lizard animal
🦖 t-rex dinosaur
🦕 sauropod dinosaur
🐙 octopus sea
🦑 squid sea
🦐 shrimp sea
🦞 lobster sea
🦀 crab sea rust
🐡 blowfish sea
🐠 tropical_fish sea
🐟 fish sea
🐬 dolphin sea
🐳 whale sea docker
🐋 whale2 sea
🦈 shark sea
🦭 seal sea
🐊 crocodile animal
🐅 tiger2 animal
🐆 leopard animal
🦓 zebra animal
🦣 mammoth animal
🐘 elephant animal
🦛 hippopotamus animal
🦏 rhinoceros animal
🐪 dromedary_camel desert
🐫 camel desert
🦒 giraffe animal
🦘 kangaroo animal
🦬 bison animal
🐃 water_buffalo animal
🐂 ox animal
🐄 cow2 animal
🐎 racehorse animal
🐖 pig2 animal
🐏 ram animal
🐑 sheep animal
🐐 goat animal
🦙 llama animal alpaca
🦌 deer animal
🐕 dog2 pet
🦮 guide_dog
🐕‍🦺 service_dog
🐩 poodle dog
🐈 cat2 pet
🐈‍⬛ black_cat
🐓 rooster bird
🦃 turkey bird thanksgiving
🦚 peacock bird
🦜 parrot bird
🦢 swan bird
🦩 flamingo bird
🕊️ dove peace bird
🐇 rabbit2 animal
🦝 raccoon animal
🦨 skunk animal
🦡 badger animal
🦫 beaver animal
🦦 otter animal
🦥 sloth slow lazy animal
🐁 mouse2 animal
🐀 rat animal
🐿️ chipmunk squirrel animal
🦔 hedgehog animal
🐾 paw_prints feet pet =feet
🐉 dragon fantasy
🐲 dragon_face fantasy
🌵 cactus desert plant
🎄 christmas_tree xmas
🌲 evergreen_tree nature
🌳 deciduous_tree nature
🌴 palm_tree beach holiday
🌱 seedling plant grow sprout
🌿 herb plant leaf
☘️ shamrock ireland
🍀 four_leaf_clover luck
🎍 bamboo plant
🪴 potted_plant house
🍃 leaves nature wind
🍂 fallen_leaf autumn fall
🍁 maple_leaf autumn canada
🍄 mushroom fungus
🐚 shell beach
🪨 rock stone
🪵 wood log
🌾 ear_of_rice wheat
💐 bouquet flowers
🌷 tulip flower spring
🌹 rose flower love
🥀 wilted_flower dead
🌺 hibiscus flower
🌸 cherry_blossom flower spring
🌼 blossom flower
🌻 sunflower flower summer
🌞 sun_with_face sunny
☀️ sunny sun weather =sun
🌝 full_moon_with_face
🌚 new_moon_with_face dark
🌛 first_quarter_moon_with_face
🌙 crescent_moon night =moon
🌕 full_moon
🌖 waning_gibbous_moon
🌗 last_quarter_moon
🌘 waning_crescent_moon
🌑 new_moon
🌒 waxing_crescent_moon
🌓 first_quarter_moon
🌔 waxing_gibbous_moon
🌎 earth_americas world globe planet
🌍 earth_africa world globe planet europe =earth
🌏 earth_asia world globe planet australia
🪐 ringed_planet saturn space
☄️ comet space
⚡ zap lightning fast electric power
🌪️ tornado storm
🌈 rainbow pride colour color
🌤️ partly_sunny_small weather
⛅ partly_sunny cloud weather
🌥️ mostly_cloudy weather
☁️ cloud weather
🌦️ sun_behind_rain_cloud weather
🌧️ rain cloud weather
⛈️ thunder_cloud_and_rain storm weather
🌩️ lightning_cloud storm weather
🌨️ snow_cloud weather
❄️ snowflake cold winter snow
☃️ snowman_with_snow winter
⛄ snowman winter
🌬️ wind_face blow
💧 droplet water
☔ umbrella rain weather
☂️ open_umbrella rain
🌊 ocean wave water sea
🌫️ fog weather
🍎 apple fruit red
🍏 green_apple fruit
🍐 pear fruit
🍊 tangerine orange fruit =orange
🍋 lemon fruit sour
🍌 banana fruit
🍉 watermelon fruit summer
🍇 grapes fruit
🍓 strawberry fruit
🫐 blueberries fruit
🍈 melon fruit
🍒 cherries fruit
🍑 peach fruit
🥭 mango fruit
🍍 pineapple fruit
🥥 coconut fruit
🥝 kiwi_fruit
🍅 tomato vegetable
🍆 eggplant aubergine vegetable
🥑 avocado
🥦 broccoli vegetable
🥬 leafy_green vegetable lettuce
🥒 cucumber vegetable
🌶️ hot_pepper spicy chili
🫑 bell_pepper vegetable
🌽 corn vegetable
🥕 carrot vegetable
🫒 olive
🧄 garlic
🧅 onion
🥔 potato
🍠 sweet_potato
🥐 croissant breakfast france
🥯 bagel breakfast
🍞 bread toast
🥖 baguette_bread france
🥨 pretzel
🧀 cheese
🥚 egg
🍳 cooking egg breakfast fried
🧈 butter
🥞 pancakes breakfast
🧇 waffle breakfast
🥓 bacon breakfast
🥩 cut_of_meat steak
🍗 poultry_leg chicken
🍖 meat_on_bone
🌭 hotdog
🍔 hamburger burger food
🍟 fries chips food
🍕 pizza food slice
🫓 flatbread
🥪 sandwich lunch
🥙 stuffed_flatbread kebab
🧆 falafel
🌮 taco mexican
🌯 burrito mexican
🫔 tamale mexican
🥗 green_salad healthy =salad
🥘 shallow_pan_of_food paella
🫕 fondue
🥫 canned_food
🍝 spaghetti pasta italian
🍜 ramen noodles soup
🍲 stew soup
🍛 curry rice
🍣 sushi japanese
🍱 bento japanese
🥟 dumpling
🍤 fried_shrimp
🍙 rice_ball
🍚 rice
🍘 rice_cracker
🥠 fortune_cookie
🥮 moon_cake
🍢 oden
🍡 dango
🍧 shaved_ice
🍨 ice_cream dessert
🍦 icecream dessert cone
🥧 pie dessert
🧁 cupcake dessert
🍰 cake dessert slice
🎂 birthday cake party
🍮 custard dessert
🍭 lollipop candy sweet
🍬 candy sweet
🍫 chocolate_bar sweet
🍿 popcorn movie
🍩 doughnut dessert =donut
🍪 cookie dessert biscuit
🌰 chestnut
🥜 peanuts nuts
🍯 honey_pot
🥛 milk_glass
🍼 baby_bottle
☕ coffee tea drink break hot
🫖 teapot
🍵 tea drink green
🧃 beverage_box juice
🥤 cup_with_straw drink soda
🧋 bubble_tea boba
🍶 sake
🍺 beer drink pub
🍻 beers cheers drink
🥂 clinking_glasses cheers champagne celebrate
🍷 wine_glass drink
🥃 tumbler_glass whisky
🍸 cocktail drink
🍹 tropical_drink holiday
🧉 mate drink
🍾 champagne celebrate bottle
🧊 ice_cube cold
🥄 spoon
🍴 fork_and_knife eat
🍽️ plate_with_cutlery eat dinner
🥣 bowl_with_spoon breakfast
🥡 takeout_box food
🥢 chopsticks
🧂 salt
⚽ soccer football sport ball
🏀 basketball sport ball
🏈 football american sport
⚾ baseball sport ball
🥎 softball sport
🎾 tennis sport
🏐 volleyball sport
🏉 rugby_football sport
🥏 flying_disc frisbee
🎱 8ball pool billiards
🪀 yo_yo
🏓 ping_pong table tennis
🏸 badminton
🏒 ice_hockey sport
🏑 field_hockey sport
🥍 lacrosse sport
🏏 cricket_game sport
🥅 goal_net
⛳ golf hole
🪁 kite
🏹 bow_and_arrow archery
🎣 fishing_pole fish
🤿 diving_mask snorkel
🥊 boxing_glove fight
🥋 martial_arts_uniform karate judo
🎽 running_shirt marathon
🛹 skateboard
🛼 roller_skate
🛷 sled
⛸️ ice_skate
🥌 curling_stone
🎿 ski winter
⛷️ skier winter
🏂 snowboarder winter
🏋️ weight_lifting gym workout
🤸 cartwheeling gymnastics
🤺 person_fencing
🏇 horse_racing
🏌️ golfing golf
🏄 surfer surf
🏊 swimmer swim
🤽 water_polo
🚣 rowboat row
🚴 bicyclist bike cycling
🚵 mountain_bicyclist bike
🏆 trophy win award champion
🥇 first_place gold medal winner
🥈 second_place silver medal
🥉 third_place bronze medal
🏅 medal_sports award
🎖️ medal_military award
🏵️ rosette
🎗️ reminder_ribbon
🎫 ticket event
🎟️ admission_tickets event
🎪 circus_tent
🎭 performing_arts theatre drama
🎨 art paint design palette
🎬 clapper film movie action
🎤 microphone sing karaoke
🎧 headphones music listen
🎼 musical_score music
🎵 musical_note music
🎶 notes music
🎹 musical_keyboard piano
🥁 drum music
🎷 saxophone music
🎺 trumpet music
🎸 guitar music rock
🪕 banjo music
🎻 violin music
🎲 game_die dice random chance
♟️ chess_pawn
🎯 dart target goal bullseye
🎳 bowling
🎮 video_game controller play
🎰 slot_machine casino
🧩 jigsaw puzzle piece
🃏 black_joker card
♠️ spades cards
♥️ hearts cards
♦️ diamonds cards
♣️ clubs cards
🚗 car red_car auto drive
🚕 taxi cab
🚙 blue_car suv
🚌 bus transport
🚎 trolleybus transport
🏎️ racing_car fast
🚓 police_car
🚑 ambulance emergency
🚒 fire_engine
🚐 minibus van
🛻 pickup_truck
🚚 truck delivery shipping
🚛 articulated_lorry truck
🚜 tractor farm
🛴 kick_scooter
🚲 bike bicycle cycle
🛵 motor_scooter
🏍️ motorcycle
🛺 auto_rickshaw
🚔 oncoming_police_car
🚡 aerial_tramway
🚠 mountain_cableway
🚃 railway_car train
🚋 tram_car
🚝 monorail
🚄 bullettrain_side train
🚅 bullettrain_front train
🚈 light_rail train
🚂 steam_locomotive train
🚆 train transport
🚇 metro subway underground
🚊 tram transport
🚉 station train
✈️ airplane plane flight travel =plane
🛫 flight_departure plane
🛬 flight_arrival plane
🛩️ small_airplane
💺 seat
🛰️ satellite_orbital space
🛸 flying_saucer ufo alien
🚁 helicopter
🛶 canoe
⛵ sailboat boat
🚤 speedboat boat
🛥️ motor_boat
🛳️ passenger_ship cruise
⛴️ ferry boat
🚢 ship boat deploy
⚓ anchor ship
🛟 ring_buoy rescue help
⛽ fuelpump gas petrol
🚏 busstop
🚦 vertical_traffic_light
🚥 traffic_light
🗺️ world_map travel
🗿 moyai stone face
🗽 statue_of_liberty new york
🗼 tokyo_tower
🏰 european_castle
🏯 japanese_castle
🏟️ stadium
🎡 ferris_wheel fair
🎢 roller_coaster fair
🎠 carousel_horse fair
⛲ fountain
⛱️ beach_umbrella
🏖️ beach holiday sea vacation
🏝️ desert_island holiday
🏜️ desert
🌋 volcano
⛰️ mountain
🏔️ mountain_snow
🗻 mount_fuji
🏕️ camping tent
⛺ tent camping
🏠 house home
🏡 house_with_garden home
🏘️ houses
🏚️ derelict_house
🏗️ building_construction crane
🏭 factory industry
🏢 office building work
🏬 department_store
🏣 post_office
🏥 hospital
🏦 bank money
🏨 hotel
🏪 convenience_store
🏫 school education
🏩 love_hotel
💒 wedding
🏛️ classical_building government museum
⛪ church
🕌 mosque
🕍 synagogue
🛕 hindu_temple
🕋 kaaba
⛩️ shinto_shrine
🌅 sunrise morning
🌄 sunrise_over_mountains morning
🌠 stars shooting star wish
🎇 sparkler fireworks
🎆 fireworks celebrate
🌇 city_sunset
🌆 city_sunrise dusk
🏙️ cityscape
🌃 night_with_stars city
🌌 milky_way space
🌉 bridge_at_night
🌁 foggy
⌚ watch time
📱 iphone phone mobile smartphone =phone
📲 calling phone
💻 computer laptop work code =laptop
⌨️ keyboard type
🖥️ desktop_computer screen
🖨️ printer
🖱️ computer_mouse
🕹️ joystick game
💽 minidisc
💾 floppy_disk save
💿 cd disc
📀 dvd disc
📼 vhs video
📷 camera photo
📸 camera_flash photo
📹 video_camera record
🎥 movie_camera film
📽️ film_projector
🎞️ film_strip
📞 telephone_receiver call
☎️ telephone call
📟 pager
📠 fax
📺 tv television
📻 radio
🎙️ studio_microphone podcast
🧭 compass direction
⏱️ stopwatch time
⏲️ timer_clock time
⏰ alarm_clock time wake
🕰️ mantelpiece_clock time
⌛ hourglass time done
⏳ hourglass_flowing_sand time wait
📡 satellite antenna
🔋 battery power
🪫 low_battery
🔌 electric_plug power
🔦 flashlight torch
🕯️ candle
🧯 fire_extinguisher
🛢️ oil_drum
💸 money_with_wings spend
💵 dollar money cash
💴 yen money
💶 euro money
💷 pound money
🪙 coin money
💰 moneybag rich money
💳 credit_card pay
💎 gem diamond jewel ruby
⚖️ balance_scale law justice
🪜 ladder
🧰 toolbox tools
🔧 wrench tool fix
🔨 hammer tool build
⚒️ hammer_and_pick tools
🛠️ hammer_and_wrench tools build settings =tools
⛏️ pick tool
🪚 carpentry_saw
🔩 nut_and_bolt
⚙️ gear settings config
🧱 bricks wall
⛓️ chains
🧲 magnet
🔫 gun water pistol
💣 bomb
🧨 firecracker
🪓 axe
🔪 hocho knife =knife
🗡️ dagger
⚔️ crossed_swords fight
🛡️ shield security protect
🚬 smoking cigarette
⚰️ coffin
🪦 headstone grave rip
🏺 amphora
🔮 crystal_ball future predict
📿 prayer_beads
🧿 nazar_amulet
💈 barber
⚗️ alembic chemistry
🔭 telescope space
🔬 microscope science
🩹 adhesive_bandage fix hotfix
🩺 stethoscope doctor
💊 pill medicine
💉 syringe vaccine
🩸 drop_of_blood
🧬 dna genetics
🦠 microbe virus
🧫 petri_dish
🧪 test_tube test science experiment
🌡️ thermometer temperature
🧹 broom clean sweep
🧺 basket laundry
🧻 roll_of_paper toilet
🚽 toilet
🚰 potable_water tap
🚿 shower
🛁 bathtub
🧼 soap wash
🪥 toothbrush
🪒 razor
🧽 sponge
🪣 bucket
🛎️ bellhop_bell service
🔑 key password access
🗝️ old_key
🚪 door
🪑 chair
🛋️ couch_and_lamp sofa
🛏️ bed sleep
🧸 teddy_bear toy
🖼️ framed_picture image art
🪞 mirror
🪟 window
🛍️ shopping bags =shopping_bags
🛒 shopping_cart buy
🎁 gift present birthday
🎈 balloon party
🎏 flags_fish
🎀 ribbon
🎎 dolls
🏮 izakaya_lantern
🎐 wind_chime
🧧 red_envelope
✉️ envelope email mail letter =email
📩 envelope_with_arrow
📨 incoming_envelope
📧 e-mail
📥 inbox_tray download
📤 outbox_tray upload
📦 package box parcel release ship
🏷️ label tag price
📪 mailbox_closed
📫 mailbox
📬 mailbox_with_mail
📭 mailbox_with_no_mail
📮 postbox
📯 postal_horn
📜 scroll history
📃 page_with_curl
📄 page_facing_up document file
📑 bookmark_tabs
🧾 receipt
📊 bar_chart graph stats
📈 chart_with_upwards_trend growth graph up
📉 chart_with_downwards_trend graph down
🗒️ spiral_notepad notes
🗓️ spiral_calendar date
📆 calendar date
📅 date calendar
🗑️ wastebasket trash delete bin =trash
📇 card_index
🗃️ card_file_box
🗳️ ballot_box vote
🗄️ file_cabinet
📋 clipboard list copy
📁 file_folder
📂 open_file_folder
🗂️ card_index_dividers
🗞️ newspaper_roll
📰 newspaper news
📓 notebook
📔 notebook_with_decorative_cover
📒 ledger
📕 closed_book
📗 green_book
📘 blue_book
📙 orange_book
📚 books library study read
📖 book read open
🔖 bookmark save
🧷 safety_pin
🔗 link url chain
📎 paperclip attach
🖇️ paperclips
📐 triangular_ruler design
📏 straight_ruler
🧮 abacus count
✂️ scissors cut
🖊️ pen write
🖋️ fountain_pen write
✒️ black_nib write
🖌️ paintbrush
🖍️ crayon
📝 memo note write pencil edit =note
✏️ pencil2 write edit =pencil
🔍 mag search find
🔎 mag_right search find
🔏 lock_with_ink_pen
🔐 closed_lock_with_key secure
🔒 lock security private
🔓 unlock open
👓 eyeglasses glasses
🕶️ dark_sunglasses
🥽 goggles
🥼 lab_coat
🦺 safety_vest
👔 necktie shirt
👕 shirt tshirt
👖 jeans
🧣 scarf
🧤 gloves
🧥 coat
🧦 socks
👗 dress
👘 kimono
🥻 sari
🩱 one_piece_swimsuit
👙 bikini
👚 womans_clothes
👛 purse
👜 handbag
👝 pouch
🎒 school_satchel backpack bag
🩴 thong_sandal
👞 mans_shoe
👟 athletic_shoe sneaker
🥾 hiking_boot
👠 high_heel
👢 boot
👑 crown king queen
👒 womans_hat
🎩 tophat magic
🎓 mortar_board graduation education
🧢 billed_cap hat
⛑️ rescue_worker_helmet
💄 lipstick
💍 ring wedding engagement
💼 briefcase work job
🧳 luggage travel
🌂 closed_umbrella
🔇 mute silent
🔈 speaker sound
🔉 sound volume
🔊 loud_sound volume
📢 loudspeaker announcement
📣 mega announcement cheer
🔔 bell notification
🔕 no_bell
🚩 triangular_flag_on_post flag
🏁 checkered_flag finish race
🎌 crossed_flags japan
🏴 black_flag
🏳️ white_flag surrender
🏳️‍🌈 rainbow_flag pride
🏳️‍⚧️ transgender_flag pride
🏴‍☠️ pirate_flag
🇪🇺 flag_european_union eu europe
🇺🇳 flag_united_nations un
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
    return { text: flagOf(region), name: `flag_${name}`, otherNames: [`flag_${region.toLowerCase()}`], keywords: [region.toLowerCase(), ...name.split("_")] };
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
