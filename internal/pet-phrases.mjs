import { activePetOccasions } from './blessing-calendar.mjs';

export const PET_PHRASES = {
  "morning": [
    "{name}，早安，新的一天已经拉开序幕，先吃口热乎早饭再开始吧。",
    "早安，{name}，晨光正好，今天也一起稳稳当当地推进吧。",
    "早安，{name}，今天要做的事，我们一件一件慢慢来。"
  ],
  "forenoon": [
    "{name}，上午好，忙起来之前先喝一口水吧。",
    "上午好，{name}，桌角已经给你留好位置啦。",
    "上午好，{name}，先做手边这一件就好。"
  ],
  "midday": [
    "{name}，中午好，忙了一上午，记得按时吃午饭、别凑合哦。",
    "午安，{name}，饭后如果有点犯困，闭眼小憩十分钟会精神很多。",
    "中午好，{name}，我也端上饭碗啦，我们一起好好吃饭。"
  ],
  "afternoon": [
    "{name}，下午好，午后容易走神，喝口温水提提神吧。",
    "下午好，{name}，累了就歇一会儿，我在桌角陪你。",
    "下午好，{name}，今天已经推进了一些，接着慢慢来吧。"
  ],
  "evening": [
    "傍晚好，{name}，天色慢慢暗下来了，今天也辛苦你啦。",
    "{name}，傍晚好，忙过手头这一点就去吃饭吧。",
    "傍晚好，{name}，窗外的光正柔和，抬头看一眼吧。"
  ],
  "nightEarly": [
    "{name}，晚上好，今晚做点让自己放松的事吧。",
    "晚上好，{name}，灯光调柔和一点，我就在旁边陪你。",
    "晚上好，{name}，剩下的事情也可以慢慢收尾。"
  ],
  "lateNight": [
    "夜深了，{name}，星星都在打哈欠了，记得别熬太久哦。",
    "深夜安好，{name}，我轻手轻脚地陪着你。",
    "夜深了，{name}，手头的事情可以留到明天，就早点休息吧。"
  ],
  "napEntry": [
    "{name}，我先闭会儿眼，有事轻轻点我一下。",
    "桌角借我打个小盹，等会儿见呀。",
    "困意来了，我眯一小会儿，{name}。"
  ],
  "idleEat": [
    "啊呜——满盆白饭干光啦！",
    "饭盆空空，肚子圆圆。",
    "最后一粒饭也吃掉啦。"
  ],
  "idleGrass": [
    "阿嚏……狗尾巴草好痒呀！",
    "小草轻轻一扫，鼻尖就忍不住啦。",
    "咦，揉揉鼻子就不痒了。"
  ],
  "care": [
    "{name}，盯着屏幕好一会儿了，看看远处放松一下眼睛吧。",
    "温水提醒到，{name}，端起杯子喝两口水再继续好不好？",
    "{name}，稍微活动一下肩膀和脖子，别让它们一直绷着呀。",
    "久坐提醒：站起来伸个懒腰吧，{name}，哪怕就三十秒也很舒服。",
    "{name}，眨眨眼睛、松松眉头，放松下来思路反而会更顺畅。",
    "如果觉得有点累了，{name}，就歇五分钟，效率不会因为休息跑掉的。",
    "{name}，坐姿检查一下哦，靠背贴实一点，腰会轻松很多。",
    "水杯见底了吗？{name}，去接杯热水顺便走两步吧。",
    "{name}，夜色越来越沉了，今天已经做得很棒，该让大脑下班啦。",
    "眼睛酸的话别硬撑，{name}，把屏幕亮度调低一点点，早点去休息。",
    "{name}，好睡眠是最好的充电器，今晚试着比昨天早睡十五分钟吧。",
    "提醒一下正在专心的 {name}：记得喘口气、喝口水，身体永远排第一。"
  ],
  "encouragement": [
    "刚才那一步搞定啦，{name}，干得漂亮，离目标又近了一截。",
    "{name}，这段时间你真的很专注，慢慢来，好结果都在路上。",
    "卡壳也没关系，{name}，换个角度想一想，或者歇两分钟灵感就来了。",
    "任务顺利收尾！{name}，给自己点个赞，节奏把握得真稳。",
    "{name}，再复杂的大问题，拆成眼前这一小步也就没那么难了。",
    "你已经比刚才又往前走了一步，{name}，每一点积累都算数。",
    "{name}，不用追求一下子完美，先把它做出来就已经赢过一半啦。",
    "电脑操作完成啦，{name}，有需要的话随时叫我继续帮忙。",
    "{name}，看到你这么认真投入，我在桌角也跟着充满干劲了。",
    "遇到难缠的 bug 或难题别心急，{name}，深吸一口气，我们一定能解开。",
    "今天这份专注值得被好好表扬，{name}，继续保持这份从容就好。",
    "{name}，无论今天进度快慢，能稳稳守住自己的节奏就已经很厉害了。"
  ],
  "chat": [
    "嗯嗯，手里的这碗热饭真香……{name}，你今天吃了什么好吃的呀？",
    "{name}，我就在桌角站一会儿，你忙你的就好。",
    "刚练了一下踮脚，差一点就够到屏幕上沿啦。",
    "狗尾巴草软乎乎的，就是不能凑鼻尖太近。",
    "尾巴轻轻晃一下，帮 {name} 把周围的小烦躁都悄悄扇走。",
    "{name}，点我是想听我讲句话，还是刚好想摸摸鱼喘口气呀？",
    "听说深海里的鲸鱼每天都在慢慢游，{name}，日子也可以不用那么赶。",
    "悄悄汇报：小鲸鱼围裙今天也很干净，{name}，随时待命陪你！",
    "{name}，如果你觉得我坐的位置挡到窗口了，直接把我拖到别的角落就好。",
    "吃饱喝足才有力气干活，{name}，可不能只有我在端碗吃饭哦。",
    "风平浪静的时候最适合专注做事，{name}，我安静在旁边给你守着海面。",
    "{name}，呆毛感应到你刚刚动了一下鼠标，需要我帮你打打气吗？",
    "{name}，不必急着追赶所有人的步伐，你有属于自己的潮汐和花期。",
    "所有安静扎根的日子，都会在某一天悄悄开出温柔的花，{name}。",
    "{name}，把大事拆小，把心事放轻，今天也会是顺顺利利的一天。",
    "微风不会催促帆船，海面总会把认真前行的人送往岸边，{name}。",
    "{name}，允许自己偶尔慢半拍，留白也是好作品里很重要的一部分。",
    "灵感常常藏在放松的那一刻，{name}，想不通时不妨先看看窗外的云。",
    "{name}，世界很大，琐事很多，但总有一小片安静的角落属于你。",
    "认真生活本身就是一种了不起的天赋，{name}，愿你常怀这份热爱。",
    "{name}，每一次微小的修正，都在把未来调成更合心意的样子。",
    "星光从不嫌夜色太长，{name}，只要还在向前，就一定能看见天亮。",
    "刚才偷偷数了一下气泡，数到第七个就忘了，{name}，你今天脑子还清醒吗？",
    "{name}，我的呆毛今天特别听话，据说这是「接下来会很顺利」的好兆头哦。",
    "听说把耳朵贴在贝壳上能听见海声，{name}，贴在键盘旁能听见努力的声音呢。",
    "小鲸鱼日常打卡：呼吸正常、眨眼正常、陪伴 {name} 的电量 100%！",
    "唔……刚才发了三秒钟呆，{name}，你应该没有发现我在偷偷放空吧？",
    "{name}，刚才敲键盘的节奏好稳呀，感觉这段思路一定特别丝滑。",
    "友情提醒：重要内容记得随手按一下保存哦，{name}，小鲸鱼替你守着进度条！",
    "{name}，如果屏幕上的字越看越像在跳舞，那就是眼睛在申请三十秒小假期啦。",
    "{name}，难题就像打结的耳机线，越急越缠得紧，喝口水再解往往一下就开了。",
    "我就在任务栏上方一寸的地方值班，{name}，既不挡按钮，一转眼又能看到我。",
    "{name}，今天窗外的天气怎么样？不管晴天还是阴天，心情都可以自己调亮度哦。",
    "突然有点想闻刚出炉面包或者热烤红薯的香气了，{name}，你今天想吃点什么呀？",
    "{name}，忙归忙，下一顿饭可千万别拿零食随便糊弄过去，好好吃饭才有力气呀。",
    "{name}，今天有没有遇到什么微小但开心的小事？哪怕只是一杯好喝的饮品也算数！",
    "生活里最舒服的瞬间，{name}，往往是忙完一件正事后长舒一口气的那三秒钟。",
    "{name}，哪怕今天只推进了一小格，也比停在原地更靠近你想要去的地方。",
    "大海从不嫌溪流细小，{name}，你认真对待过的每一件小事都会汇成底气。",
    "{name}，偶尔电量见底不是退步，只是提醒你该靠岸停泊、补给一下温柔了。",
    "温柔待人很好，{name}，但别忘了把同样多的耐心和宽容也留一份给自己。",
    "{name}，慢船也能看尽沿途灯塔，按自己舒服的航速前行就是最好的安排。"
  ],
  "clicked": [
    "{name}，你来找我啦。今天也陪你待一会儿。",
    "被你轻轻点了一下，小鲸鱼尾巴都翘起来了。"
  ],
  "dropped": [
    "轻点放我下来呀~",
    "刚才偷偷看了你一眼，你发现了吗？",
    "终于着陆啦，谢谢你接住我。"
  ],
  "wake": [
    "{name}，唔……你来叫醒我啦，我在呢。",
    "小鲸鱼醒啦，让我陪你一会儿吧。"
  ]
};

/** Festival, 24 solar term, modern & international holiday phrases matched dynamically by date. */
export const PET_OCCASION_PHRASES = Object.freeze({
  // --- Chinese traditional & New Year ---
  new_year_eve: [
    "{name}，跨年倒计时亮起来啦，今晚一起迎接全新的开始吧！",
    "旧年的最后一页快翻完啦，{name}，把开心的回忆都收进小口袋里吧。",
    "{name}，今年辛苦你一路坚持到这里，跨过零点就是崭新的一年啦。",
  ],
  new_year: [
    "{name}，新年的第一页已经翻开啦，今年我也在桌角陪你一起慢慢写。",
    "元旦快乐，{name}，今天不急着赶进度，先给自己泡杯暖暖的茶吧。",
    "新的一年开始了，{name}，愿今年你的每一次出发都顺顺利利。",
  ],
  laba: [
    "{name}，过了腊八就是年，今天记得喝一碗软糯香甜的腊八粥哦。",
    "腊八安暖，{name}，把五谷杂粮的香气炖进冬日里，整个人都会暖起来。",
  ],
  little_new_year: [
    "{name}，小年快乐，窗外的年味越来越浓啦，手头的事也可以慢慢收尾了。",
    "小年到，{name}，扫去一年的小灰尘，把桌角和心情都收拾得亮堂堂的吧。",
  ],
  lunar_eve: [
    "{name}，小鲸鱼窗花贴好啦，今晚年夜饭一定要吃得暖暖饱饱的哦！",
    "窗外烟花亮起来啦，{name}，今晚安心守岁，电脑的事先放一边吧。",
    "除夕安暖，{name}，谢谢你这一年一直带着我，明年也要继续一起走。",
  ],
  spring_day1: [
    "{name}，过年好！祝你新的一年好运连连，天天都有好心情！",
    "大年初一，{name}，送你一颗大橘子，祝你一整年都大吉大利！",
    "新春大吉，{name}，我替你把一整年的小幸运都装进饭盆里啦。",
  ],
  spring_day2: [
    "{name}，初二安喜，出门走亲访友或逛逛庙会，沾一沾满街的热闹年气吧！",
    "初二的庙会好热闹呀，{name}，连红狮子都被糖葫芦吸引过来啦。",
  ],
  spring_day5: [
    "{name}，正月初五迎财神！小财神推着金元宝来啦，祝你今年财福双至！",
    "破五纳福，{name}，愿你新岁灵感泉涌，钱包和好运一起鼓鼓的！",
  ],
  lantern_festival: [
    "{name}，元宵快乐，今晚记得吃一碗热乎乎的汤圆哦，甜咸我都支持。",
    "提着小灯笼逛花街去咯，{name}，愿你今年的前路灯火常明、岁岁顺心。",
    "过了元宵才算圆满收尾年味，{name}，愿接下来的每一天都亮堂堂的。",
  ],
  dragon_head: [
    "{name}，二月二龙抬头，愿你今年鸿运当头、做事处处顺风顺水！",
    "春雷轻响万物醒，{name}，今天剪个利落发型、换个好心情也不错呀。",
  ],
  dragon_boat: [
    "{name}，端午安康，今天有没有吃到清香软糯的粽子呀？",
    "夏天的风越来越热了，{name}，注意防暑，愿你这个仲夏平安顺心。",
    "{name}，我这里挂了一枚小鲸鱼香囊，祝你端午安康、百事顺意。",
  ],
  qixi: [
    "{name}，七夕快乐，今晚银河一定很温柔，愿所有美好的心意都不被辜负。",
    "星河迢迢，{name}，不管是和重要的人相伴，还是好好爱自己，都一样浪漫呀。",
  ],
  mid_autumn: [
    "{name}，中秋快乐，今晚的月亮一定很圆，记得吃块月饼、赏赏月色。",
    "海上升明月，{name}，我就在桌角陪着你，愿你今夜温暖舒心、事事圆满。",
    "{name}，要是忙得晚了，也记得抬头看一眼今晚的圆月再休息哦。",
  ],
  double_ninth: [
    "{name}，重阳安康，秋高气爽，得空不妨登高吹吹风、看看满山秋色。",
    "岁岁重阳，{name}，记得给家里长辈发句问候，也愿你常保轻松自在。",
  ],

  // --- 24 Solar Terms ---
  term_lichun: [
    "{name}，立春到啦！寒意正悄悄退场，愿新的一季把好消息都吹到你窗边。",
    "一年之计在于春，{name}，听说立春咬口脆生生的春饼会特别有精神哦。",
  ],
  term_yushui: [
    "{name}，雨水节气到，春雨润物细无声，出门记得随手带把小伞呀。",
    "空气里开始有湿润的草木香了，{name}，早晚还有点微凉，别急着减太多衣。",
  ],
  term_jingzhe: [
    "{name}，惊蛰春雷轻响，沉睡的小生命都醒来啦，今天也一起元气开工吧！",
    "春意藏不住啦，{name}，惊蛰吃口清甜的梨子，润润嗓子继续向前冲。",
  ],
  term_chunfen: [
    "{name}，今天是春分，白天和黑夜一样长，生活和休息也要平衡好哦。",
    "春风不偏不倚，{name}，听说春分立蛋特别好玩，休息时也可以试试看。",
  ],
  term_qingming: [
    "{name}，清明安康，窗外的春色正软，得空不妨出去走走、吹吹春风。",
    "细雨微凉，{name}，清明时节最适合放慢脚步，愿你心境澄明、岁岁平安。",
  ],
  term_guyu: [
    "{name}，谷雨是春天的最后一站啦，泡一杯清香春茶，留住这抹翠绿吧。",
    "雨生百谷，{name}，愿你这段时间种下的努力，都在后面悄悄抽芽结果。",
  ],
  term_lixia: [
    "{name}，立夏到啦！树荫越来越浓，愿这个夏天清爽畅快、烦恼全消。",
    "夏天轻轻敲门咯，{name}，天气渐热，手边记得常备温水或清爽果茶呀。",
  ],
  term_xiaoman: [
    "{name}，小满未满，刚刚好才是最舒服的状态，不必事事都逼自己到满分哦。",
    "麦穗初盈，{name}，人生小满胜万全，祝你今天也收获一份恰到好处的欢喜。",
  ],
  term_mangzhong: [
    "{name}，芒种忙种，正是耕耘的好时候，一步一步稳稳推进就好，我陪着你。",
    "夏风吹过麦浪，{name}，忙完手头这一段，记得好好犒劳一下认真的自己。",
  ],
  term_xiazhi: [
    "{name}，夏至白昼最长，阳光满满当当的，晚上也别忘了早点歇息补精力。",
    "听说夏至吃碗清爽的凉面特别解暑，{name}，今天午饭要不要安排上呀？",
  ],
  term_xiaoshu: [
    "{name}，小暑入伏渐热，空调别开太低，偶尔起来活动一下更舒服哦。",
    "小鲸鱼把尾巴当小扇子给你扇风啦，{name}，暑气渐重，记得多补水分。",
  ],
  term_dashu: [
    "{name}，大暑是一年里最热情的时候，出门注意防晒，冰西瓜可以安排上啦！",
    "窗外蝉鸣响亮，{name}，再热的天气也会慢慢起风，安心在室内吹凉风吧。",
  ],
  term_liqiu: [
    "{name}，立秋到啦！虽然白天还有余热，但晚风已经开始悄悄带点温柔咯。",
    "立秋贴秋膘，{name}，今天理直气壮地吃顿自己最喜欢的美食好不好？",
  ],
  term_chushu: [
    "{name}，处暑出暑，闷热终于要慢慢退场啦，抬头看看今天的云一定很通透。",
    "暑气渐收，{name}，早晚微风拂面，最适合下班后慢悠悠散一小段步。",
  ],
  term_bailu: [
    "{name}，白露秋分夜，一夜凉一夜，晚上睡觉记得把薄被盖严实哦。",
    "露水凝在草尖上亮晶晶的，{name}，秋意渐深，手边可以换回热饮啦。",
  ],
  term_qiufen: [
    "{name}，秋分平分秋色，稻穗金黄、桂香浮动，愿你收获满怀的踏实与喜悦。",
    "天朗气清的秋分日，{name}，风也温柔、光也柔和，适合专注做喜欢的事。",
  ],
  term_hanlu: [
    "{name}，寒露节气露水更凉了，注意脚踝和肩颈保暖，别着凉呀。",
    "满城桂花香正浓，{name}，捧一杯热茶暖暖手，秋天的节奏慢一点真舒服。",
  ],
  term_shuangjiang: [
    "{name}，霜降是秋天的最后一片枫叶啦，吃颗甜甜的霜降柿子，事事如意哦！",
    "早晚已经有清冽的寒意了，{name}，厚一点的外套可以提前准备出来啦。",
  ],
  term_lidong: [
    "{name}，立冬快乐！寒潮要来了，记得吃顿热腾腾的饺子或暖锅补补元气。",
    "冬天悄悄展开画卷啦，{name}，无论外面多冷，桌角这盏小暖灯一直陪着你。",
  ],
  term_xiaoxue: [
    "{name}，小雪节气到，天冷最适合缩在暖和的地方，听着轻音乐慢慢做事。",
    "不知道今年会不会下雪呢？{name}，天干物燥，别忘了多喝温水润润喉哦。",
  ],
  term_daxue: [
    "{name}，大雪仲冬至，围巾手套都戴好，出门一定记得把自己裹得暖暖的！",
    "寒风呼呼吹的时候，{name}，一碗热汤和片刻放松就是最棒的充电方式。",
  ],
  term_dongzhi: [
    "{name}，冬至安暖！今晚黑夜最长，但从明天起，阳光就会一天天多起来啦。",
    "冬至大如年，{name}，不管今天吃饺子还是吃汤圆，都要吃得热乎乎的哦！",
  ],
  term_xiaohan: [
    "{name}，小寒料峭，进入一年里最冷的腊月啦，手脚冰凉的话快搓搓手暖和一下。",
    "腊梅正在寒风里悄悄打苞呢，{name}，越冷的时候，热饮和好心情越珍贵呀。",
  ],
  term_dahan: [
    "{name}，大寒是二十四节气的最后一站，熬过最冷这几天，春天就不远啦！",
    "岁末大寒，{name}，小鲸鱼替你挡住窗外冷风，安安心心迎接即将到来的新年吧。",
  ],

  // --- Modern Gregorian holidays ---
  womens_day: [
    "{name}，三月芳菲正好，愿你自在绽放、不被定义，永远闪闪发光。",
    "春风十里，{name}，愿每一份温柔与力量都被好好看见、稳稳珍藏。",
  ],
  arbor_day: [
    "{name}，植树节快乐！窗台添一抹小绿意，眼睛看久了屏幕也会放松很多哦。",
    "种下一棵树，也种下一份期待，{name}，愿你今天的坚持都在未来长成绿荫。",
  ],
  labor_day: [
    "{name}，劳动节快乐！平时那么认真，今天请理直气壮地休息一会儿。",
    "五一假期到了，{name}，不管是出门看风景，还是在家睡个懒觉，都很棒！",
  ],
  youth_day: [
    "{name}，五四快乐，愿你眼里永远藏着好奇与热忱，脚步轻盈、自在奔赴山海。",
    "保持热爱的人永远年轻，{name}，今天也带着这份少年气继续探索吧！",
  ],
  childrens_day: [
    "{name}，六一儿童节快乐！不管是几岁的大朋友，今天都有权买一份喜欢的零食！",
    "小鲸鱼宣布今天允许摸鱼十分钟，{name}，愿你心里永远住着无忧无虑的小孩。",
  ],
  teachers_day: [
    "{name}，教师节快乐，向每一位照亮过我们前路的师长与引路人道一声感谢。",
    "秋风轻拂九月，{name}，愿那些温暖过你的教诲与善意，一直伴你行稳致远。",
  ],
  national_day: [
    "{name}，国庆快乐！长假来啦，祝你玩得尽兴、歇得舒坦、满载好心情。",
    "秋高气爽的好时节，{name}，不管出门旅行还是宅家放松，我都在桌角等你回来。",
  ],
  programmer_day: [
    "{name}，1024 快乐！祝你今天代码零报错、灵感不停机、早点顺利收工！",
    "悄悄给电脑施了一道「永不崩溃」的小鲸鱼魔法，{name}，1024 也要记得护眼呀！",
  ],

  // --- International / foreign holidays (8 curated) ---
  april_fools: [
    "紧急通知：你的桌面宠物刚才学会了后空翻！……哈哈骗你的，{name}，愚人节快乐！",
    "{name}，今天收到离谱消息记得多眨两下眼，但我陪着你这件事绝对不是玩笑哦。",
  ],
  easter: [
    "{name}，复活节快乐！我把三枚小彩蛋藏在桌角阴影里啦，愿今天满是新生与希望。",
    "春日彩蛋与小兔子来报到，{name}，愿你把旧疲惫留在昨天，轻装迎来新活力！",
  ],
  mothers_day: [
    "{name}，母亲节到了，记得给妈妈发句暖心的话或打个电话，道一声辛苦啦。",
    "康乃馨开得正温柔，{name}，愿全天下温柔守护我们的母亲都健康顺遂、笑口常开。",
  ],
  fathers_day: [
    "{name}，父亲节快乐，深沉的爱常常不善言辞，今天别忘了向爸爸说声谢谢呀。",
    "六月的风暖暖的，{name}，愿家里的顶梁柱们身体硬朗、少些操劳、多些舒心。",
  ],
  halloween: [
    "不给糖就用鲸鱼尾巴轻轻拍桌角！{name}，万圣节快乐，今晚要吃颗甜甜的糖哦！",
    "{name}，南瓜灯点亮啦，小幽灵们都在街上开派对，我只在桌角负责卖萌不吓人～",
    "Trick or Treat！{name}，我假装披了件深海小斗篷，是不是有点酷又有点可爱？",
  ],
  thanksgiving: [
    "{name}，感恩节快乐，谢谢你平时一直带着我在桌角看风景，能陪着你真好。",
    "初冬微凉，{name}，感谢这一年帮助过我们的人，也谢谢一直努力前行的自己。",
  ],
  christmas_eve: [
    "{name}，平安夜快乐，记得吃一颗脆甜的平安果，愿你往后岁岁平安、无忧无虑。",
    "壁炉与彩灯都亮起来啦，{name}，把袜子挂在桌角边，说不定明天会有好消息哦。",
  ],
  christmas: [
    "Merry Christmas！{name}，圣诞老人要是忙不过来，小鲸鱼先送你一整年的好运气！",
    "{name}，圣诞快乐！窗外也许在飘雪，但桌角的小彩灯永远为你亮着暖暖的光。",
    "叮叮当，叮叮当～{name}，今天给自己点一杯热可可，好好享受冬日的仪式感吧！",
  ],

  // --- User birthday ---
  birthday: [
    "{name}，生日快乐！今天你是绝对的主角，许个悄悄藏在心底的愿望吧。",
    "蜡烛点亮啦，{name}，谢谢你来到这个世界，愿新的一岁把最好的温柔都留给你。",
    "{name}，生日快乐！今天一定要吃块喜欢的蛋糕，剩下的烦心事通通明天再说。",
  ],
});

const placeholder = /\{(?:name|称呼)\}/gu;

export function formatGreeting(template, nickname = '') {
  const name = nickname.trim();
  let text = template.trim();
  if (name) text = text.replace(placeholder, () => name);
  else {
    text = text
      .replace(/^\{(?:name|称呼)\}[\s，,、：:]*/u, '')
      .replace(/[，,]\s*\{(?:name|称呼)\}(?=[。！？!?.\s]*$)/u, '')
      .replace(/[，,]\s*\{(?:name|称呼)\}\s*([，,。！？!?：:])/gu, (_, mark) => mark === ',' ? '，' : mark)
      .replace(placeholder, '你');
  }
  return text.replace(/(?<=[\p{Script=Han}])\s+(?=[\p{Script=Han}：，。！？])/gu, '').trim();
}

export function greetingCategory(dateOrHour, minute = 0) {
  const time = dateOrHour instanceof Date
    ? dateOrHour.getHours() * 60 + dateOrHour.getMinutes()
    : dateOrHour * 60 + minute;
  if (time < 5 * 60 || time >= 22 * 60) return 'lateNight';
  if (time < 9 * 60) return 'morning';
  if (time < 11 * 60 + 30) return 'forenoon';
  if (time < 14 * 60) return 'midday';
  if (time < 17 * 60 + 30) return 'afternoon';
  if (time < 19 * 60 + 30) return 'evening';
  return 'nightEarly';
}

export function occasionPhrasesForDate(date, profile) {
  if (!(date instanceof Date)) return [];
  const occasions = activePetOccasions(date, { birthday: profile?.birthday });
  const lines = [];
  for (const id of occasions) {
    const group = PET_OCCASION_PHRASES[id];
    if (!group) continue;
    for (const template of group) lines.push(formatGreeting(template, profile?.nickname ?? ''));
  }
  return [...new Set(lines.filter(Boolean))];
}

export function createPhrasePicker(random = Math.random) {
  const recent = [];
  function chooseFrom(combined, preferred = []) {
    const unseen = combined.filter(line => !recent.includes(line));
    const unseenPreferred = preferred.filter(line => unseen.includes(line));
    let pool = unseenPreferred.length ? unseenPreferred : unseen;
    if (pool.length === 0) {
      // A small category may exhaust all candidates before the recent list rotates.
      const oldest = recent.find(line => combined.includes(line));
      pool = oldest ? [oldest] : combined;
    }
    const line = pool[Math.floor(random() * pool.length)];
    if (recent.includes(line)) recent.splice(recent.indexOf(line), 1);
    recent.push(line);
    if (recent.length > 8) recent.shift();
    return line;
  }

  return (category, profile, { allowCustom = true, date = null } = {}) => {
    const custom = allowCustom
      ? (profile.customPhrases ?? []).map(line => formatGreeting(line, profile.nickname)).filter(Boolean)
      : [];
    const occasion = category === 'chat' && date instanceof Date
      ? occasionPhrasesForDate(date, profile)
      : [];
    if (occasion.length > 0 && !(profile.preferCustomPhrases && custom.some(line => !recent.includes(line))) && random() < 0.5) {
      return chooseFrom(occasion);
    }
    const builtin = PET_PHRASES[category].map(line => formatGreeting(line, profile.nickname));
    const combined = [...new Set([...builtin, ...custom])];
    return chooseFrom(combined, profile.preferCustomPhrases ? custom : []);
  };
}
