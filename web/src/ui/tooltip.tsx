import { Tooltip as KobalteTooltip } from "@kobalte/core/tooltip";
import type { JSX } from "solid-js";

export function Tooltip(props: { content: JSX.Element; children: JSX.Element; openDelay?: number }) {
  return <KobalteTooltip openDelay={props.openDelay ?? 200} gutter={8}>
    <KobalteTooltip.Trigger as="span" tabindex={0} class="ui-tooltip-trigger">{props.children}</KobalteTooltip.Trigger>
    <KobalteTooltip.Portal>
      <KobalteTooltip.Content class="ui-tooltip-content">
        <KobalteTooltip.Arrow class="ui-tooltip-arrow" />
        {props.content}
      </KobalteTooltip.Content>
    </KobalteTooltip.Portal>
  </KobalteTooltip>;
}
