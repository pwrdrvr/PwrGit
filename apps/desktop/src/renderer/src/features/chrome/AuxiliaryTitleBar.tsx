import { currentPlatform } from "../../lib/platform";
import { TitleBarBrand } from "./Brand";
import { WindowControls } from "./WindowControls";
import {
  hoverTooltip,
  useViewportTooltip
} from "../../lib/useViewportTooltip";

export function AuxiliaryTitleBar(props: {
  section: string;
  title: string;
  detail?: string | undefined;
  maximizable?: boolean | undefined;
  /** Explicit only in deterministic platform component tests. */
  platform?: string | undefined;
}) {
  const tip = useViewportTooltip();
  const platform = props.platform ?? currentPlatform();
  return (
    <header className="titlebar auxiliary-titlebar" data-window-strip="">
      <div className="titlebar__gutter" />
      <TitleBarBrand />
      <div className="auxiliary-titlebar__breadcrumb">
        <span className="auxiliary-titlebar__section">{props.section}</span>
        <span aria-hidden="true" className="auxiliary-titlebar__separator">
          ›
        </span>
        <span
          className="auxiliary-titlebar__title"
          {...hoverTooltip(tip, props.title)}
        >
          {props.title}
        </span>
      </div>
      <div className="titlebar__spacer" />
      {props.detail && (
        <span className="auxiliary-titlebar__detail">
          Profile <b>{props.detail}</b>
        </span>
      )}
      {platform === "linux" && (
        <WindowControls
          {...(props.maximizable === undefined
            ? {}
            : { maximizable: props.maximizable })}
        />
      )}
      {tip.tooltipNode}
    </header>
  );
}
