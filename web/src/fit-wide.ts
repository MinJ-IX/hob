/**
 * 电脑上，卡片里的表格、图示按原样摆开放不进文字的宽度（46em）时，给那一块标上 data-wide，由样式放宽到整列
 * （styles.css「卡片宽度」）。卡片内部是尺寸容器（container-type），内容撑不开外层，光靠样式判断不了。
 */
function fit(hov: HTMLElement): void {
  if (window.innerWidth < 768) return;
  for (const block of hov.querySelectorAll<HTMLElement>(":scope > :is(.hc, .tablecard)")) {
    const room = 46 * parseFloat(getComputedStyle(hov).fontSize);
    const wide = (box: Element | null, natural: number) => box !== null && block.clientWidth - box.clientWidth + natural > room;
    const table = [...block.querySelectorAll<HTMLElement>("table")].some((el) => {
      el.style.width = "max-content";
      const over = wide(el.parentElement, el.offsetWidth);
      el.style.width = "";
      return over;
    });
    const diagram = () => [...block.querySelectorAll<SVGSVGElement>(".siu-mmd-stage > svg")].some((svg) => wide(svg.parentElement, svg.viewBox?.baseVal?.width ?? 0));
    block.toggleAttribute("data-wide", table || diagram());
  }
}

/** 用作消息块的 ref：挂上时判断一次，内容或窗口变了再判断。 */
export function fitWide(hov: HTMLElement | null): (() => void) | undefined {
  if (!hov || typeof ResizeObserver === "undefined") return undefined;
  fit(hov);
  const observer = new ResizeObserver(() => fit(hov));
  observer.observe(hov);
  return () => observer.disconnect();
}
