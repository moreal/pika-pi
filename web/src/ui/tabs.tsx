import { Tabs as KobalteTabs } from "@kobalte/core/tabs";
import { splitProps, type ComponentProps } from "solid-js";

type TabsRootProps = ComponentProps<typeof KobalteTabs>;
type TabsListProps = ComponentProps<typeof KobalteTabs.List>;
type TabsTriggerProps = ComponentProps<typeof KobalteTabs.Trigger>;
type TabsContentProps = ComponentProps<typeof KobalteTabs.Content>;

function TabsRoot(props: TabsRootProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <KobalteTabs {...rest} class={local.class ? `ui-tabs ${local.class}` : "ui-tabs"} />;
}

function TabsList(props: TabsListProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <KobalteTabs.List {...rest} class={local.class ? `ui-tabs-list ${local.class}` : "ui-tabs-list"} />;
}

function TabsTrigger(props: TabsTriggerProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <KobalteTabs.Trigger {...rest}
    class={local.class ? `ui-tabs-trigger ${local.class}` : "ui-tabs-trigger"} />;
}

function TabsContent(props: TabsContentProps) {
  const [local, rest] = splitProps(props, ["class"]);
  return <KobalteTabs.Content {...rest}
    class={local.class ? `ui-tabs-content ${local.class}` : "ui-tabs-content"} />;
}

export const Tabs = Object.assign(TabsRoot, {
  List: TabsList,
  Trigger: TabsTrigger,
  Content: TabsContent,
});
