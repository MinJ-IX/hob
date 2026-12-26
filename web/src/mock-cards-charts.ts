/**
 * ?mock=1&scene=charts-*：趋势、条形、时间线三种新卡片组件和关键数字的小走势线。
 * 每张一个场景，方便截图对照；内容全部现编，跨不同领域。
 */
export interface ChartMockScene {
  user: string;
  reply: string;
}

const days = Array.from({ length: 30 }, (_, index) => `${index + 1}日`);

const trendCard = [
  "傍晚那一场人数最多，周末两天翻了一倍，工作日前半夜还有不少空位。",
  "",
  '<card title="夜场观虫预约人数" subtitle="植物园温室夜场 · 本月第 2 周">',
  '<trend title="每晚预约人次" unit="人次" labels="周一|周二|周三|周四|周五|周六|周日" values="86|74|92|101|168|242|226" />',
  "</card>",
  "",
  "周末两场已经排到 19:30，要是再加一场，我可以先问讲解志愿者有没有空。",
].join("\n");

const trendCardTwoSeries = [
  "白班和晚班的出杯量差得挺明显，晚班这两个月一直在往上走。",
  "",
  '<card title="咖啡档口出杯量" subtitle="近六周 · 白班 08:00–14:00 / 晚班 14:00–20:00">',
  '<trend style="bar" unit="杯" labels="第1周|第2周|第3周|第4周|第5周|第6周">',
  '<series label="白班" values="620|655|611|640|672|698" />',
  '<series label="晚班" values="380|420|455|510|548|590" />',
  "</trend>",
  "</card>",
].join("\n");

const barsCard = [
  "暑期活动报名最多的还是木工和陶艺，摄影那门差一点招满，剩下的都还有名额。",
  "",
  '<card title="暑期活动报名人数" subtitle="社区活动中心 · 截至本周三">',
  '<bars title="各活动已报名" unit="人" sort="desc">',
  '<part label="亲子木工入门" value="42" sub="周六上午 · 还有 8 个名额" />',
  '<part label="拉坯与手捏陶艺" value="36" sub="周三晚 · 还有 4 个名额" />',
  '<part label="社区街拍摄影" value="28" sub="周日下午 · 还有 2 个名额" />',
  '<part label="旧衣改造缝纫" value="19" sub="周四晚 · 名额充足" />',
  '<part label="城市观鸟入门" value="11" sub="周六清晨 · 名额充足" />',
  "</bars>",
  "</card>",
].join("\n");

const timelineCard = [
  "这次线上事故从告警到复核结束一共用了 45 分钟，期间的两次操作都记了下来。",
  "",
  '<card title="一次版本发布的过程" subtitle="周三晚间 · 线上环境">',
  '<timeline title="发生了什么">',
  '<event time="20:12" title="灰度组出现 5xx" sub="约 3% 的请求失败，告警机器人拉起了值班人" tone="danger" />',
  '<event time="20:19" title="定位到新配置" sub="缓存过期时间写错，导致回源打满" tone="warning" />',
  '<event time="20:26" title="停掉灰度" sub="把 5% 的流量全部切回上一版" tone="active" />',
  '<event time="20:41" title="修正配置并小流量重试" sub="先放 1% 观察 10 分钟" tone="active" />',
  '<event time="20:57" title="全量并复核" sub="失败率回到 0.02%，与发布前持平" tone="success" />',
  "</timeline>",
  "</card>",
].join("\n");

const statCard = [
  "这六周共享单车的周转次数一直在涨，周末的早晚高峰最明显。",
  "",
  '<card title="本周车辆周转" subtitle="城东片区 · 共 1,860 辆车">',
  '<stat label="本周周转次数" value="36,420" unit="次" note="较上周 +8.4%" tone="good" trend="28400,30100,31500,32200,33600,36420" />',
  '<stat label="平均单次骑行" value="12.6" unit="分钟" note="与上月基本持平" />',
  '<stat label="故障报修" value="27" unit="辆" note="较上周少 5 辆" tone="good" />',
  "</card>",
].join("\n");

const statCardNoTrend = [
  "本周换电高峰集中在周四夜里，其余几天都很平稳。",
  "",
  '<card title="换电柜使用情况" subtitle="社区东门 · 12 个电池仓">',
  '<stat label="本周换电" value="1,284" unit="次" note="较上周 +3.1%" trend="1210,1188,1240,1306,1284" />',
  '<stat label="满仓时长" value="6.2" unit="小时/天" note="周三最长，达到 9 小时" tone="bad" />',
  '<stat label="空仓时长" value="1.4" unit="小时/天" note="夜间基本无空仓" tone="good" />',
  "</card>",
].join("\n");

const edgeTrendCard = [
  "整整一个月的两条线路客流都在往上走，月末那几天涨得最快。",
  "",
  '<card title="园区通勤客流" subtitle="8 月 1–30 日 · 两条班车线路">',
  `<trend title="每日乘车人次" unit="人次" labels="${days.join("|")}">`,
  `<series label="北环线" values="${Array.from({ length: 30 }, (_, index) => 210 + Math.round(index * 6.4) + (index % 7 === 5 || index % 7 === 6 ? -36 : 0)).join("|")}" />`,
  `<series label="南环线" values="${Array.from({ length: 30 }, (_, index) => 160 + Math.round(index * 4.1) + (index % 7 === 5 || index % 7 === 6 ? -22 : 0)).join("|")}" />`,
  "</trend>",
  "</card>",
].join("\n");

const edgeBarsCard = [
  "把十二个片区的月度损益排了一下，有三个片区还在亏损，北边两个大区贡献了大部分利润。",
  "",
  '<card title="各片区月度损益" subtitle="单位：万元 · 按大小排序">',
  '<bars title="本月盈亏" unit="万元" sort="desc">',
  '<part label="北城中心商务区（含三个写字楼群）" value="86" sub="广告与场地租赁回升" />',
  '<part label="东湖高新技术产业园" value="72" sub="两家新客户签约" />',
  '<part label="西站交通枢纽商业体" value="58" />',
  '<part label="南岸滨江住宅片区" value="41" sub="物业增值服务带动" />',
  '<part label="老城历史文化街区" value="23" />',
  '<part label="大学城生活服务区" value="12" sub="暑期客流下降" />',
  '<part label="北郊物流仓储园" value="6" />',
  '<part label="山前度假片区" value="-8" sub="淡季维护成本高" />',
  '<part label="西郊花卉苗木基地" value="-14" />',
  '<part label="南湖湿地公园配套" value="-21" sub="改造期间暂停营业" />',
  '<part label="机场临空服务园" value="-33" sub="新开站点尚未爬坡" />',
  '<part label="港口冷链转运中心" value="-47" sub="电价与人工同时上涨" />',
  "</bars>",
  "</card>",
].join("\n");

const edgeTimelineCard = [
  "这次跨区搬迁从决定到恢复营业用了 19 天，8 个节点都在这张卡上。",
  "",
  '<card title="一次门店搬迁的经过" subtitle="老城区 → 新商区 · 共 19 天">',
  '<timeline title="关键节点">',
  '<event time="第 1 天" title="确认新址" sub="签下新商区一层，租金比老店低 12%" tone="success" />',
  '<event time="第 3 天" title="提交变更材料" sub="营业执照地址与消防备案同时提交" />',
  '<event time="第 6 天" title="老店开始清仓" sub="库存分三批转到临时仓" tone="active" />',
  '<event time="第 9 天" title="消防验收没过" sub="后厨排烟风管需要加长，返工两天" tone="danger" />',
  '<event time="第 11 天" title="排烟返工完成" sub="复验通过，拿到验收意见书" tone="success" />',
  '<event time="第 13 天" title="设备进场调试" sub="冷柜、蒸箱、收银系统一天装完" tone="active" />',
  '<event time="第 16 天" title="试营业两天" sub="日均客流约为老店的 0.8 倍" tone="warning" />',
  '<event time="第 19 天" title="正式营业" sub="老店会员卡全部迁移完成" tone="success" />',
  "</timeline>",
  "</card>",
].join("\n");

export const CHARTS_SCENES: Record<string, ChartMockScene> = {
  "charts-calc": {
    user: "每册印刷费 12 元，制版费 80 元。让我调一下册数，看看每册摊下来多少钱。",
    reply: `<card title="小册子印制预算" subtitle="含一次制版费 · 不含运费">
<slider name="copies" label="印制数量" min="10" max="100" step="5" default="40" unit="册" />
<calc name="total" value="{copies*12+80}" />
<stats layout="grid">
<stat label="总费用" value="{total}" unit="元" icon="book" />
<stat label="每册成本" value="{round(total/copies,2)}" unit="元" />
</stats>
<trend title="平均成本随印量的变化" unit="元" x="copies" from="10" to="100"><series label="每册" value="{total/copies}" /></trend>
<when test="{total>1000}"><callout tone="warning">总费用已超过一千元。</callout></when>
</card>`,
  },
  // 电脑上宽内容的宽度：普通卡片和文字对齐，表格、图示按内容撑开
  "wide-cards": {
    user: "合唱团巡演的四个场地帮我比一比，再把行程排出来。",
    reply: `四个场地都问过了。**音质和交通都省心的是滨江剧场**；想压预算就选老仓库，不过它没有现成的合唱台阶，需要提前一天进场自己搭，搬运的人手要另外算。

<card title="四个演出场地对比" subtitle="按 60 人合唱团、单场两小时询价" badge="推荐滨江剧场" tone="info">
| 场地 | 舞台与声学 | 设备与后台 | 费用 | 交通 | 档期 |
| --- | --- | --- | --- | --- | --- |
| 滨江剧场<br>（首选） | 反音罩完整，混响约 1.8 秒 | \`A 型\`合唱台阶 6 组，化妆间 **4** 间 | 9,800 元/场 | 地铁口步行 5 分钟 | 周五、周六晚 |
| 大学礼堂 | 混响偏短，需要加话筒 | 台阶 4 组，化妆间 2 间 | 6,200 元/场 | 校内限行，大巴停北门 | 周日全天 |
| 老仓库 | 空间高，混响约 3 秒 | 没有台阶，提前一天搭建 | 4,500 元/场 | 离地铁 2 公里 | 整周都空 |
| 市民中心 | 中规中矩 | 台阶 5 组，化妆间共用 | 7,000 元/场 | 有地下车库 | 周三晚 |

<callout tone="warning">滨江剧场的周六档期只留到这周五。</callout>
</card>

行程按滨江剧场排，换别的场地只动第二天：

| 日期 | 上午 | 下午 | 晚上 | 负责人 |
| --- | --- | --- | --- | --- |
| 第一天<br>（周五） | 大巴出发，途中用餐 | 入住，声部分开练习 | 全体合练两小时 | 领队 |
| 第二天 | 走台、调灯光 | 带妆彩排 | 正式演出 | 舞台监督 |

<card title="还差两件事">
<item title="订大巴" sub="两辆 49 座，周三前要定下来" />
<item title="印节目单" sub="等曲目最后确认，印 400 份" />
</card>`,
  },
  // 只有三列短内容的表格：不用撑宽
  "wide-cards-small": {
    user: "这周浇水的记录给我看看。",
    reply: `<card title="本周浇水记录" subtitle="阳台 12 盆">
| 日期 | 用水 | 备注 |
| --- | ---: | --- |
| 周一 | 3.2 升 | 正常 |
| 周四 | 4.1 升 | 高温加量 |
</card>`,
  },
  "charts-survey": {
    user: "我听完了两场室内乐，想逐项给演出打分。",
    reply: `<card title="室内乐听后感" paged>
<rating name="balance" label="声部平衡" required/>
<rating name="rhythm" label="节奏表现" required/>
<input name="comment" label="还有什么想记下来的？" />
<button primary submit>保存评价</button>
</card>`,
  },
  "charts-pack": {
    user: "清晨去湿地写生，帮我列个能打勾的准备清单。",
    reply: `<card title="湿地写生" subtitle="出发前对照行囊勾选">
<checklist title="画具与随身物品">
<toggle name="paper" label="速写本和铅笔" checked/>
<toggle name="brush" label="水彩和储水笔" checked/>
<toggle name="seat" label="折叠坐垫"/>
<toggle name="coat" label="防水外套"/>
</checklist>
<callout tone="success" title="入园预约" badge="已确认">东门集合，早上七点半。</callout>
</card>`,
  },
  "charts-review": {
    user: "用两张翻卡考考我认识的云，再给个辨认提示。",
    reply: `<card title="看云辨形">
<flashcards><flash front="薄如羽毛，呈丝缕状" back="卷云"/><flash front="底部平坦，上部像花椰菜" back="积云"/></flashcards>
<steps><step title="看轮廓">找出云朵边缘是清晰还是松散。</step><step title="看纹理">丝状和团块状是两种不同线索。</step></steps>
</card>`,
  },
  "charts-ranges": {
    user: "把上周两个菌房的温湿度范围分开列给我。",
    reply: `<card title="菌房环境记录" subtitle="上周实测范围">
<tabs><tab label="温度"><bars mode="range" unit="℃"><part label="一号房" min="16" max="21"/><part label="二号房" min="18" max="24"/></bars></tab>
<tab label="湿度"><bars mode="range" unit="%"><part label="一号房" min="73" max="85"/><part label="二号房" min="78" max="90"/></bars></tab></tabs>
<item title="数据完整率" value="100%" value-sub="连续七天" value-tone="good"/>
</card>`,
  },
  "charts-trend": {
    user: "植物园夜场这周每晚预约了多少人？给我看看趋势。",
    reply: trendCard,
  },
  "charts-trend-dark": {
    user: "植物园夜场这周每晚预约了多少人？给我看看趋势。",
    reply: trendCard,
  },
  "charts-trend-columns": {
    user: "咖啡档口这两个月白班晚班各出了多少杯？想看两边的走势。",
    reply: trendCardTwoSeries,
  },
  "charts-trend-columns-dark": {
    user: "咖啡档口这两个月白班晚班各出了多少杯？想看两边的走势。",
    reply: trendCardTwoSeries,
  },
  "charts-bars": {
    user: "暑期几个活动的报名人数帮我排一下，看看哪个快满了。",
    reply: barsCard,
  },
  "charts-bars-dark": {
    user: "暑期几个活动的报名人数帮我排一下，看看哪个快满了。",
    reply: barsCard,
  },
  "charts-timeline": {
    user: "周三那次线上事故后来是怎么处理的？按时间给我讲一遍。",
    reply: timelineCard,
  },
  "charts-timeline-dark": {
    user: "周三那次线上事故后来是怎么处理的？按时间给我讲一遍。",
    reply: timelineCard,
  },
  "charts-stat": {
    user: "共享单车这周的周转情况怎么样？和最近几周比呢？",
    reply: statCard,
  },
  "charts-stat-dark": {
    user: "共享单车这周的周转情况怎么样？和最近几周比呢？",
    reply: statCard,
  },
  "charts-stat-mixed": {
    user: "换电柜这周用得怎么样？",
    reply: statCardNoTrend,
  },
  "charts-edge-trend": {
    user: "把八月份两条通勤班车整月的每日客流都拉出来看看。",
    reply: edgeTrendCard,
  },
  "charts-edge-bars": {
    user: "十二个片区这个月的盈亏都排一下，亏损的也要列出来。",
    reply: edgeBarsCard,
  },
  "charts-edge-timeline": {
    user: "这次门店搬迁从头到尾都发生了什么？按时间列出来。",
    reply: edgeTimelineCard,
  },
};

/** 深色场景的 id 只影响界面主题，内容与浅色一致。 */
export const CHART_SCENE_IDS = Object.keys(CHARTS_SCENES);
