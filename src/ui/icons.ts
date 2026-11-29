import type { Context } from "@buzz/author";

export function createIcons(ctx: Context) {
  const React = ctx.react;
  const h = React.createElement;

  const makeIcon = (
    displayName: string,
    children: () => React.ReactNode[],
  ) => {
    const Comp = React.forwardRef<
      SVGSVGElement,
      { size?: number | string; className?: string }
    >(function Icon(props, ref) {
      const size = props.size ?? 20;
      return h(
        "svg",
        {
          ref,
          width: size,
          height: size,
          viewBox: "0 0 24 24",
          fill: "none",
          stroke: "currentColor",
          strokeWidth: 1.8,
          strokeLinecap: "round",
          strokeLinejoin: "round",
          className: props.className,
          "aria-hidden": "true",
        },
        ...children(),
      );
    });
    Comp.displayName = displayName;
    return Comp;
  };

  const OpenCodeIcon = makeIcon("OpenCodeIcon", () => [
    h("rect", { key: "r", x: 3, y: 4, width: 18, height: 16, rx: 3 }),
    h("path", { key: "p1", d: "M8 10l3 2-3 2" }),
    h("path", { key: "p2", d: "M13 14h3" }),
  ]);

  const AntigravityIcon = makeIcon("AntigravityIcon", () => [
    h("path", { key: "p1", d: "M12 3l8 16h-4l-4-8-4 8H4l8-16z" }),
    h("circle", { key: "c", cx: 12, cy: 17, r: 1.5 }),
  ]);

  const MuseIcon = makeIcon("MuseIcon", () => [
    h("path", { key: "p1", d: "M4 18V6l5 6 3-4 3 4 5-6v12" }),
  ]);

  const ProvidersIcon = makeIcon("ProvidersIcon", () => [
    h("rect", { key: "r1", x: 3, y: 4, width: 18, height: 6, rx: 2 }),
    h("rect", { key: "r2", x: 3, y: 14, width: 18, height: 6, rx: 2 }),
    h("circle", { key: "c1", cx: 7, cy: 7, r: 1 }),
    h("circle", { key: "c2", cx: 7, cy: 17, r: 1 }),
  ]);

  return {
    OpenCodeIcon,
    AntigravityIcon,
    MuseIcon,
    ProvidersIcon,
  };
}
