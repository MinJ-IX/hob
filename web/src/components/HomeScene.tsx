// 首页顶部的像素小景（「Hob 的一天」）：主助手用现有形象坐在窗边小桌前，
// 窗外是错落屋顶、天空与几朵云，随本地时段（清晨/白天/傍晚/夜晚）和浅深色自然变化。
import type { AssistantSummary } from "../../../shared/types.ts";
import { Avatar } from "../sprites.tsx";

export type DayPeriod = "morning" | "day" | "dusk" | "night";

/** 按本地小时划分四个时段，驱动像素小景的日光与夜色。 */
export function dayPeriod(hour: number): DayPeriod {
  if (hour >= 6 && hour < 11) return "morning";
  if (hour >= 11 && hour < 17) return "day";
  if (hour >= 17 && hour < 20) return "dusk";
  return "night";
}

function DesktopBack({ period }: { period: DayPeriod }) {
  const lit = period === "dusk" || period === "night";
  const night = period === "night";
  const dusk = period === "dusk";
  const morning = period === "morning";
  const day = period === "day";

  return (
    <svg className="hscene-svg hscene-back" viewBox="0 0 112 46" shapeRendering="crispEdges" aria-hidden="true">
      {/* 窗框外缘：轻轻收圆两角，不压重边框 */}
      <rect x="20" y="2" width="76" height="1" fill="var(--sc-frame)" />
      <rect x="19" y="3" width="1" height="1" fill="var(--sc-frame)" />
      <rect x="96" y="3" width="1" height="1" fill="var(--sc-frame)" />
      <rect x="18" y="4" width="1" height="27" fill="var(--sc-frame)" />
      <rect x="97" y="4" width="1" height="27" fill="var(--sc-frame)" />

      {/* 窗内分层像素天空 */}
      <rect x="20" y="3" width="76" height="1" fill="var(--sc-sky1)" />
      <rect x="19" y="4" width="78" height="5" fill="var(--sc-sky1)" />
      <rect x="19" y="9" width="78" height="6" fill="var(--sc-sky2)" />
      <rect x="19" y="15" width="78" height="7" fill="var(--sc-sky3)" />
      <rect x="19" y="22" width="78" height="9" fill="var(--sc-sky4)" />

      {/* 清晨太阳（左高） */}
      {morning ? (
        <g>
          <rect x="33" y="7" width="5" height="5" fill="var(--sc-celestial-glow)" opacity="0.55" />
          <rect x="34" y="8" width="3" height="3" fill="var(--sc-celestial)" />
        </g>
      ) : null}

      {/* 白天太阳（右上，克制小光晕） */}
      {day ? (
        <g>
          <rect x="83" y="6" width="5" height="5" fill="var(--sc-celestial-glow)" opacity="0.55" />
          <rect x="84" y="7" width="3" height="3" fill="var(--sc-celestial)" />
        </g>
      ) : null}

      {/* 傍晚落日（屋顶后低垂） */}
      {dusk ? (
        <g>
          <rect x="65" y="16" width="8" height="6" fill="var(--sc-celestial-glow)" opacity="0.5" />
          <rect x="66" y="17" width="6" height="5" fill="var(--sc-celestial)" />
          <rect x="67" y="16" width="4" height="1" fill="var(--sc-celestial)" />
        </g>
      ) : null}

      {/* 夜晚弯月与星点 */}
      {night ? (
        <g>
          <rect x="85" y="6" width="2" height="1" fill="var(--sc-celestial)" />
          <rect x="84" y="7" width="2" height="1" fill="var(--sc-celestial)" />
          <rect x="83" y="8" width="2" height="2" fill="var(--sc-celestial)" />
          <rect x="84" y="10" width="2" height="1" fill="var(--sc-celestial)" />
          <rect x="85" y="11" width="3" height="1" fill="var(--sc-celestial)" />
          <rect x="87" y="10" width="1" height="1" fill="var(--sc-celestial)" />
          {/* 轻柔星点 */}
          <rect x="25" y="7" width="1" height="1" fill="var(--sc-star)" />
          <rect x="36" y="11" width="1" height="1" fill="var(--sc-star)" opacity="0.7" />
          <rect x="46" y="6" width="1" height="1" fill="var(--sc-star)" />
          <rect x="45" y="6" width="3" height="1" fill="var(--sc-star)" opacity="0.32" />
          <rect x="46" y="5" width="1" height="3" fill="var(--sc-star)" opacity="0.32" />
          <rect x="57" y="9" width="1" height="1" fill="var(--sc-star)" opacity="0.65" />
          <rect x="70" y="7" width="1" height="1" fill="var(--sc-star)" />
          <rect x="69" y="7" width="3" height="1" fill="var(--sc-star)" opacity="0.3" />
          <rect x="70" y="6" width="1" height="3" fill="var(--sc-star)" opacity="0.3" />
          <rect x="92" y="13" width="1" height="1" fill="var(--sc-star)" opacity="0.7" />
        </g>
      ) : null}

      {/* 几小朵像素云（夜晚减淡收少，白天柔和飘浮） */}
      {!night ? (
        <g>
          {/* 左云 */}
          <rect x="26" y="8" width="4" height="1" fill="var(--sc-cloud)" />
          <rect x="24" y="9" width="8" height="2" fill="var(--sc-cloud)" />
          <rect x="25" y="11" width="7" height="1" fill="var(--sc-cloud-sh)" />
          {/* 中云 */}
          <rect x="50" y="5" width="5" height="1" fill="var(--sc-cloud)" />
          <rect x="48" y="6" width="10" height="2" fill="var(--sc-cloud)" />
          <rect x="49" y="8" width="9" height="1" fill="var(--sc-cloud-sh)" />
          {/* 右云 */}
          <rect x="73" y="11" width="4" height="1" fill="var(--sc-cloud)" />
          <rect x="71" y="12" width="8" height="2" fill="var(--sc-cloud)" />
          <rect x="72" y="14" width="7" height="1" fill="var(--sc-cloud-sh)" />
        </g>
      ) : (
        <g opacity="0.55">
          <rect x="27" y="12" width="8" height="1" fill="var(--sc-cloud)" />
          <rect x="25" y="13" width="11" height="1" fill="var(--sc-cloud-sh)" />
          <rect x="64" y="13" width="7" height="1" fill="var(--sc-cloud)" />
        </g>
      )}

      {/* 远景建筑剪影（拉出层次） */}
      <rect x="19" y="21" width="13" height="10" fill="var(--sc-roof-far)" />
      <rect x="22" y="19" width="7" height="2" fill="var(--sc-roof-far)" />
      <rect x="35" y="19" width="13" height="12" fill="var(--sc-roof-far2)" />
      <rect x="41" y="16" width="1" height="3" fill="var(--sc-roof-far2)" />
      <rect x="55" y="20" width="15" height="11" fill="var(--sc-roof-far)" />
      <rect x="58" y="18" width="9" height="2" fill="var(--sc-roof-far)" />
      <rect x="78" y="21" width="19" height="10" fill="var(--sc-roof-far2)" />

      {/* 近景错落屋顶：左陶土斜顶 + 小烟囱 */}
      <rect x="22" y="21" width="2" height="4" fill="var(--sc-roof-a-sh)" />
      <rect x="24" y="23" width="7" height="1" fill="var(--sc-roof-a)" />
      <rect x="22" y="24" width="11" height="1" fill="var(--sc-roof-a)" />
      <rect x="20" y="25" width="15" height="1" fill="var(--sc-roof-a-sh)" />
      <rect x="21" y="26" width="13" height="5" fill="var(--sc-wall-a)" />
      <rect x="24" y="28" width="2" height="2" fill={lit ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={lit ? "0.95" : "0.45"} />
      <rect x="29" y="28" width="2" height="2" fill="var(--sc-roof-b)" opacity="0.35" />

      {/* 中左灰蓝尖顶屋 */}
      <rect x="44" y="21" width="3" height="1" fill="var(--sc-roof-b)" />
      <rect x="42" y="22" width="7" height="1" fill="var(--sc-roof-b)" />
      <rect x="40" y="23" width="11" height="1" fill="var(--sc-roof-b)" />
      <rect x="38" y="24" width="15" height="1" fill="var(--sc-roof-b-sh)" />
      <rect x="39" y="25" width="13" height="6" fill="var(--sc-wall-b)" />
      <rect x="42" y="27" width="2" height="2" fill="var(--sc-roof-b)" opacity="0.38" />
      <rect x="47" y="27" width="2" height="2" fill={lit ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={lit ? "0.9" : "0.38"} />

      {/* 中右暖赭平坡顶 */}
      <rect x="57" y="23" width="15" height="2" fill="var(--sc-roof-c)" />
      <rect x="56" y="25" width="17" height="1" fill="var(--sc-roof-a-sh)" opacity="0.7" />
      <rect x="57" y="26" width="15" height="5" fill="var(--sc-wall-a)" />
      <rect x="60" y="28" width="2" height="2" fill={lit ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={lit ? "0.95" : "0.38"} />
      <rect x="65" y="28" width="2" height="2" fill="var(--sc-roof-b)" opacity="0.35" />
      <rect x="69" y="28" width="2" height="2" fill={night ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={night ? "0.85" : "0.35"} />

      {/* 屋间小树冠 */}
      <rect x="74" y="26" width="4" height="5" fill="var(--sc-leaf-sh)" opacity="0.85" />
      <rect x="75" y="25" width="2" height="2" fill="var(--sc-leaf)" opacity="0.85" />

      {/* 右侧小屋顶 */}
      <rect x="83" y="22" width="7" height="1" fill="var(--sc-roof-a)" />
      <rect x="81" y="23" width="11" height="1" fill="var(--sc-roof-a)" />
      <rect x="79" y="24" width="15" height="1" fill="var(--sc-roof-a-sh)" />
      <rect x="80" y="25" width="13" height="6" fill="var(--sc-wall-b)" />
      <rect x="83" y="27" width="2" height="2" fill={night ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={night ? "0.9" : "0.38"} />
      <rect x="88" y="27" width="2" height="2" fill={lit ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={lit ? "0.85" : "0.35"} />

      {/* 细窗棂与窗台 */}
      <rect x="62" y="3" width="1" height="28" fill="var(--sc-frame)" opacity="0.85" />
      <rect x="15" y="31" width="86" height="1" fill="var(--sc-sill-hi)" />
      <rect x="15" y="32" width="86" height="2" fill="var(--sc-sill)" />
    </svg>
  );
}

function DesktopFront({ period }: { period: DayPeriod }) {
  const lampOn = period === "dusk" || period === "night";

  return (
    <svg className="hscene-svg hscene-front" viewBox="0 0 112 46" shapeRendering="crispEdges" aria-hidden="true">
      {/* 傍晚/夜晚小台灯暖光（克制、柔和、有层次） */}
      {lampOn ? (
        <g opacity={period === "night" ? "0.18" : "0.11"}>
          <rect x="85" y="29" width="6" height="2" fill="var(--sc-lamp-bulb)" />
          <rect x="82" y="31" width="11" height="2" fill="var(--sc-lamp-bulb)" />
          <rect x="78" y="33" width="16" height="3" fill="var(--sc-lamp-bulb)" />
        </g>
      ) : null}

      {/* 地面轻影与小木桌 */}
      <rect x="9" y="44" width="94" height="1" fill="var(--sc-shadow)" />
      <rect x="13" y="39" width="2" height="5" fill="var(--sc-desk-leg)" />
      <rect x="97" y="39" width="2" height="5" fill="var(--sc-desk-leg)" />
      <rect x="15" y="39" width="82" height="1" fill="var(--sc-desk-sh)" />
      <rect x="7" y="36" width="98" height="1" fill="var(--sc-desk-hi)" />
      <rect x="7" y="37" width="98" height="2" fill="var(--sc-desk)" />

      {/* 左侧小绿植（陶土盆 + 几片错落像素叶） */}
      <rect x="14" y="25" width="2" height="2" fill="var(--sc-leaf-hi)" />
      <rect x="13" y="27" width="3" height="2" fill="var(--sc-leaf)" />
      <rect x="18" y="26" width="3" height="2" fill="var(--sc-leaf-hi)" />
      <rect x="17" y="28" width="3" height="2" fill="var(--sc-leaf)" />
      <rect x="11" y="29" width="3" height="2" fill="var(--sc-leaf)" />
      <rect x="14" y="29" width="4" height="3" fill="var(--sc-leaf-sh)" />
      <rect x="15" y="28" width="2" height="3" fill="var(--sc-leaf)" />
      <rect x="12" y="32" width="8" height="1" fill="var(--sc-pot)" />
      <rect x="13" y="33" width="6" height="3" fill="var(--sc-pot)" />
      <rect x="17" y="33" width="2" height="3" fill="var(--sc-pot-sh)" />

      {/* 桌上的小笔记本电脑（微侧向主助手） */}
      <rect x="57" y="28" width="11" height="7" fill="var(--sc-lap-dark)" />
      <rect x="58" y="29" width="9" height="5" fill="var(--sc-screen)" />
      <rect x="59" y="30" width="4" height="1" fill="var(--sc-lap-dark)" opacity="0.35" />
      <rect x="59" y="32" width="5" height="1" fill="var(--sc-lap-dark)" opacity="0.28" />
      <rect x="65" y="32" width="1" height="1" fill="var(--accent)" />
      <rect x="53" y="35" width="16" height="1" fill="var(--sc-lap-hi)" />
      <rect x="54" y="36" width="14" height="0" fill="var(--sc-lap)" />

      {/* 小杯子与两缕轻热气 */}
      <rect x="75" y="29" width="1" height="1" fill="var(--sc-steam)" />
      <rect x="77" y="30" width="1" height="1" fill="var(--sc-steam)" />
      <rect x="74" y="32" width="5" height="4" fill="var(--sc-mug)" />
      <rect x="78" y="32" width="1" height="4" fill="var(--sc-mug-sh)" />
      <rect x="79" y="33" width="1" height="2" fill="var(--sc-mug-sh)" />

      {/* 右侧小台灯 */}
      <rect x="90" y="35" width="6" height="1" fill="var(--sc-lamp-arm)" />
      <rect x="93" y="29" width="1" height="6" fill="var(--sc-lamp-arm)" />
      <rect x="92" y="27" width="2" height="2" fill="var(--sc-lamp-arm)" />
      <rect x="89" y="25" width="4" height="1" fill="var(--sc-lamp)" />
      <rect x="87" y="26" width="6" height="2" fill="var(--sc-lamp)" />
      <rect x="91" y="26" width="2" height="2" fill="var(--sc-lamp-sh)" />
      {lampOn ? <rect x="88" y="28" width="3" height="1" fill="var(--sc-lamp-bulb)" /> : null}
    </svg>
  );
}

function CompactBack({ period }: { period: DayPeriod }) {
  const lit = period === "dusk" || period === "night";
  const night = period === "night";
  const dusk = period === "dusk";

  return (
    <svg className="hscene-svg hscene-back" viewBox="0 0 70 38" shapeRendering="crispEdges" aria-hidden="true">
      {/* 手机重排后的紧凑像素窗 */}
      <rect x="9" y="2" width="52" height="1" fill="var(--sc-frame)" />
      <rect x="8" y="3" width="1" height="1" fill="var(--sc-frame)" />
      <rect x="61" y="3" width="1" height="1" fill="var(--sc-frame)" />
      <rect x="7" y="4" width="1" height="21" fill="var(--sc-frame)" />
      <rect x="62" y="4" width="1" height="21" fill="var(--sc-frame)" />

      {/* 分层像素天空 */}
      <rect x="9" y="3" width="52" height="1" fill="var(--sc-sky1)" />
      <rect x="8" y="4" width="54" height="4" fill="var(--sc-sky1)" />
      <rect x="8" y="8" width="54" height="5" fill="var(--sc-sky2)" />
      <rect x="8" y="13" width="54" height="5" fill="var(--sc-sky3)" />
      <rect x="8" y="18" width="54" height="7" fill="var(--sc-sky4)" />

      {/* 天体与云 */}
      {night ? (
        <g>
          <rect x="52" y="5" width="2" height="1" fill="var(--sc-celestial)" />
          <rect x="51" y="6" width="2" height="2" fill="var(--sc-celestial)" />
          <rect x="52" y="8" width="2" height="1" fill="var(--sc-celestial)" />
          <rect x="53" y="9" width="2" height="1" fill="var(--sc-celestial)" />
          <rect x="14" y="6" width="1" height="1" fill="var(--sc-star)" />
          <rect x="28" y="5" width="1" height="1" fill="var(--sc-star)" />
          <rect x="40" y="8" width="1" height="1" fill="var(--sc-star)" opacity="0.75" />
          <rect x="57" y="11" width="1" height="1" fill="var(--sc-star)" opacity="0.65" />
        </g>
      ) : (
        <g>
          {dusk ? (
            <rect x="44" y="14" width="5" height="4" fill="var(--sc-celestial)" />
          ) : (
            <g>
              <rect x="51" y="5" width="4" height="4" fill="var(--sc-celestial-glow)" opacity="0.5" />
              <rect x="52" y="6" width="2" height="2" fill="var(--sc-celestial)" />
            </g>
          )}
          <rect x="15" y="7" width="4" height="1" fill="var(--sc-cloud)" />
          <rect x="13" y="8" width="8" height="2" fill="var(--sc-cloud)" />
          <rect x="14" y="10" width="7" height="1" fill="var(--sc-cloud-sh)" />
          <rect x="35" y="6" width="5" height="1" fill="var(--sc-cloud)" />
          <rect x="33" y="7" width="9" height="2" fill="var(--sc-cloud)" />
          <rect x="34" y="9" width="8" height="1" fill="var(--sc-cloud-sh)" />
        </g>
      )}

      {/* 远景与错落屋顶 */}
      <rect x="8" y="17" width="12" height="8" fill="var(--sc-roof-far)" />
      <rect x="26" y="16" width="13" height="9" fill="var(--sc-roof-far2)" />
      <rect x="48" y="17" width="14" height="8" fill="var(--sc-roof-far)" />

      {/* 左屋 */}
      <rect x="12" y="19" width="6" height="1" fill="var(--sc-roof-a)" />
      <rect x="10" y="20" width="10" height="1" fill="var(--sc-roof-a-sh)" />
      <rect x="11" y="21" width="8" height="4" fill="var(--sc-wall-a)" />
      <rect x="14" y="22" width="2" height="2" fill={lit ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={lit ? "0.92" : "0.38"} />

      {/* 中屋 */}
      <rect x="29" y="18" width="6" height="1" fill="var(--sc-roof-b)" />
      <rect x="27" y="19" width="10" height="1" fill="var(--sc-roof-b-sh)" />
      <rect x="28" y="20" width="8" height="5" fill="var(--sc-wall-b)" />
      <rect x="31" y="22" width="2" height="2" fill={lit ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={lit ? "0.9" : "0.35"} />

      {/* 右屋 */}
      <rect x="46" y="19" width="10" height="2" fill="var(--sc-roof-c)" />
      <rect x="46" y="21" width="10" height="4" fill="var(--sc-wall-a)" />
      <rect x="49" y="22" width="2" height="2" fill={night ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={night ? "0.9" : "0.38"} />
      <rect x="53" y="22" width="2" height="2" fill={lit ? "var(--sc-win-lit)" : "var(--sc-roof-b)"} opacity={lit ? "0.85" : "0.35"} />

      {/* 窗棂与窗台 */}
      <rect x="39" y="3" width="1" height="22" fill="var(--sc-frame)" opacity="0.85" />
      <rect x="5" y="25" width="60" height="1" fill="var(--sc-sill-hi)" />
      <rect x="5" y="26" width="60" height="1" fill="var(--sc-sill)" />
    </svg>
  );
}

function CompactFront({ period }: { period: DayPeriod }) {
  const lampOn = period === "dusk" || period === "night";

  return (
    <svg className="hscene-svg hscene-front" viewBox="0 0 70 38" shapeRendering="crispEdges" aria-hidden="true">
      {lampOn ? (
        <g opacity={period === "night" ? "0.2" : "0.12"}>
          <rect x="53" y="24" width="6" height="2" fill="var(--sc-lamp-bulb)" />
          <rect x="50" y="26" width="10" height="4" fill="var(--sc-lamp-bulb)" />
        </g>
      ) : null}

      {/* 小桌与底影 */}
      <rect x="6" y="36" width="58" height="1" fill="var(--sc-shadow)" />
      <rect x="9" y="32" width="2" height="4" fill="var(--sc-desk-leg)" />
      <rect x="59" y="32" width="2" height="4" fill="var(--sc-desk-leg)" />
      <rect x="11" y="32" width="48" height="1" fill="var(--sc-desk-sh)" />
      <rect x="4" y="30" width="62" height="1" fill="var(--sc-desk-hi)" />
      <rect x="4" y="31" width="62" height="1" fill="var(--sc-desk)" />

      {/* 绿植 */}
      <rect x="8" y="22" width="2" height="2" fill="var(--sc-leaf-hi)" />
      <rect x="7" y="24" width="3" height="2" fill="var(--sc-leaf)" />
      <rect x="11" y="23" width="2" height="2" fill="var(--sc-leaf-hi)" />
      <rect x="9" y="25" width="3" height="2" fill="var(--sc-leaf-sh)" />
      <rect x="7" y="27" width="6" height="1" fill="var(--sc-pot)" />
      <rect x="8" y="28" width="4" height="2" fill="var(--sc-pot)" />
      <rect x="11" y="28" width="1" height="2" fill="var(--sc-pot-sh)" />

      {/* 小电脑 */}
      <rect x="38" y="23" width="10" height="6" fill="var(--sc-lap-dark)" />
      <rect x="39" y="24" width="8" height="4" fill="var(--sc-screen)" />
      <rect x="40" y="25" width="4" height="1" fill="var(--sc-lap-dark)" opacity="0.35" />
      <rect x="45" y="26" width="1" height="1" fill="var(--accent)" />
      <rect x="35" y="29" width="14" height="1" fill="var(--sc-lap-hi)" />

      {/* 右侧小台灯 */}
      <rect x="57" y="29" width="5" height="1" fill="var(--sc-lamp-arm)" />
      <rect x="59" y="24" width="1" height="5" fill="var(--sc-lamp-arm)" />
      <rect x="56" y="21" width="4" height="1" fill="var(--sc-lamp)" />
      <rect x="54" y="22" width="6" height="2" fill="var(--sc-lamp)" />
      {lampOn ? <rect x="55" y="24" width="3" height="1" fill="var(--sc-lamp-bulb)" /> : null}
    </svg>
  );
}

export function HomeScene({
  assistant,
  hour,
  busy = false,
  compact = false,
}: {
  assistant?: Pick<AssistantSummary, "id" | "sprite">;
  hour: number;
  busy?: boolean;
  compact?: boolean;
}) {
  const period = dayPeriod(hour);
  return (
    <div
      className={`hscene${compact ? " compact" : ""}`}
      data-period={period}
      aria-hidden="true"
    >
      {compact ? <CompactBack period={period} /> : <DesktopBack period={period} />}
      {assistant ? (
        <span className="hscene-av">
          <Avatar
            assistantId={assistant.id}
            sprite={assistant.sprite}
            size={compact ? 30 : 40}
            free
            motion={busy ? "work" : "home"}
          />
        </span>
      ) : null}
      {compact ? <CompactFront period={period} /> : <DesktopFront period={period} />}
    </div>
  );
}
