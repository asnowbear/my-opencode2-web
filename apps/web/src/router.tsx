import { createRootRoute, createRoute, createRouter, Outlet, useNavigate } from "@tanstack/react-router";
import { useEffect } from "react";
import { useQuery } from "@tanstack/react-query";
import { harborApi } from "./lib/api";
import { LoginScreen, WorkspaceScreen } from "./workspace";

function RootLayout() {
  const me = useQuery({ queryKey: ["me"], queryFn: harborApi.me, retry: false });
  if (me.isPending) return <main className="grid h-full place-items-center text-sm text-muted-foreground">正在连接 Harbor</main>;
  if (me.isError || me.data == null) return <LoginScreen />;
  return <Outlet />;
}

const rootRoute = createRootRoute({ component: RootLayout });

function IndexPage() {
  const navigate = useNavigate();
  const workspaces = useQuery({ queryKey: ["workspaces"], queryFn: harborApi.workspaces });
  useEffect(() => {
    const first = workspaces.data?.[0];
    if (first) void navigate({ to: "/w/$workspaceId", params: { workspaceId: first.id } });
  }, [workspaces.data, navigate]);
  if (workspaces.data && workspaces.data.length === 0) return <WorkspaceScreen />;
  return <main className="grid h-full place-items-center text-sm text-muted-foreground">正在打开工作区</main>;
}

const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: IndexPage });
const workspaceRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$workspaceId",
  component: WorkspaceScreen,
});
const settingsRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$workspaceId/settings",
  component: WorkspaceScreen,
});
const chatRoute = createRoute({
  getParentRoute: () => rootRoute,
  path: "/w/$workspaceId/c/$chatId",
  component: WorkspaceScreen,
});

const routeTree = rootRoute.addChildren([indexRoute, workspaceRoute, settingsRoute, chatRoute]);

export const router = createRouter({ routeTree });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
