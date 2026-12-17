import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { RouterProvider } from "@tanstack/react-router";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { router } from "./router";
import "./index.css";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => {
        const status = (error as { status?: number }).status;
        if (status === 401 || status === 403 || status === 404) return false;
        return failureCount < 3;
      },
    },
  },
});

queryClient.getQueryCache().subscribe((event) => {
  if (event.type !== "updated") return;
  const status = (event.query.state.error as { status?: number } | null)?.status;
  if (status !== 401 || event.query.queryKey[0] === "me") return;
  if (queryClient.getQueryData(["me"]) == null) return;
  queryClient.setQueryData(["me"], null);
});

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
    </QueryClientProvider>
  </StrictMode>,
);
