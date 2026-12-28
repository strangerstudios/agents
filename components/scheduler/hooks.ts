import { addFilter, registeredHookGroups } from "@/lib/plugins/hooks";
import type {
  DashboardWidget,
  PluginMenuItem,
  PluginView,
} from "@/lib/plugins/types";

export function registerSchedulerHooks() {
  if (registeredHookGroups.has("scheduler:ui")) return;
  registeredHookGroups.add("scheduler:ui");

  addFilter(
    "sidebar:menuItems",
    (items: (PluginMenuItem & { adminOnly?: boolean })[]) => [
      ...items,
      {
        id: "scheduler",
        label: "Scheduler",
        icon: "clock",
        position: 16,
        adminOnly: true,
      },
    ],
  );

  addFilter("sidebar:views", (views: PluginView[]) => [
    ...views,
    { id: "scheduler", component: "scheduler/View" },
  ]);

  addFilter("dashboard:widgets", (widgets: DashboardWidget[]) => [
    ...widgets,
    {
      id: "scheduler",
      title: "Scheduler",
      compactLabel: "jobs",
      position: 46,
      component: "scheduler/DashCard",
      navigateView: "scheduler",
      adminOnly: true,
    },
  ]);
}

registerSchedulerHooks();
