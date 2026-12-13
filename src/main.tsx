import "./global.css";

import { createRoot } from "react-dom/client";
import { Suspense } from "react";
import { lazyWithRetry } from "./utils/lazyWithRetry";
import { initVersionCheck } from "./utils/versionCheck";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { ToastContainer } from "react-toastify";
import "react-toastify/dist/ReactToastify.css";
import { TooltipProvider } from "@/components/ui/tooltip";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Routes, Route, Navigate, Outlet } from "react-router-dom";
import "./lib/i18n";
import { ThemeProvider } from "./contexts/ThemeContext";
import { AuthProvider } from "./contexts/AuthContext";
import { CatalogProvider } from "./contexts/CatalogContext";
import { SidebarProvider } from "./contexts/SidebarContext";
import { LoadingProvider } from "./contexts/LoadingContext";
import { ProtectedRoute } from "./components/ProtectedRoute";
import { AdminLayout } from "./components/AdminLayout";
import { Login } from "./pages/Login";
import { PageSkeleton } from "./components/ui/PageSkeleton";

// Resilient Lazy load all pages with automatic chunk retry and cache-busting reload
const QuickCheckout = lazyWithRetry(() => import("./pages/QuickCheckout").then(m => ({ default: m.QuickCheckout })));
const Invoices = lazyWithRetry(() => import("./pages/Invoices").then(m => ({ default: m.Invoices })));
const BarcodeLabels = lazyWithRetry(() => import("./pages/BarcodeLabels").then(m => ({ default: m.BarcodeLabels })));
const Products = lazyWithRetry(() => import("./pages/Products").then(m => ({ default: m.Products })));
const Categories = lazyWithRetry(() => import("./pages/Categories").then(m => ({ default: m.Categories })));
const Suppliers = lazyWithRetry(() => import("./pages/Suppliers"));
const GRN = lazyWithRetry(() => import("./pages/GRN"));
const Customers = lazyWithRetry(() => import("./pages/Customers").then(m => ({ default: m.Customers })));
const Settings = lazyWithRetry(() => import("./pages/Settings").then(m => ({ default: m.Settings })));
const Help = lazyWithRetry(() => import("./pages/Help").then(m => ({ default: m.Help })));
const NotFound = lazyWithRetry(() => import("./pages/NotFound"));

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // ── Network Resilience: Auto-refetch on reconnect & window focus ──
      refetchOnWindowFocus: true,
      refetchOnReconnect: true,
      retry: 2,
      staleTime: 30_000, // 30s cache freshness for high-latency links
      gcTime: 5 * 60 * 1000, // 5 min garbage collection
    },
    mutations: {
      retry: 1,
    },
  },
});

const AppContent = () => {
  return (
    <>
      <AuthProvider>
        <CatalogProvider>
          <SidebarProvider>
            <BrowserRouter future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
              <LoadingProvider>
                <ErrorBoundary>
                  <Routes>
                    {/* Public Login Route */}
                    <Route path="/login" element={<Login />} />

                    {/* Protected Routes — Persistent AdminLayout with non-blocking Suspense PageSkeleton */}
                    <Route
                      element={
                        <ProtectedRoute>
                          <AdminLayout>
                            <Suspense fallback={<PageSkeleton />}>
                              <Outlet />
                            </Suspense>
                          </AdminLayout>
                        </ProtectedRoute>
                      }
                    >
                      <Route path="/" element={<Navigate to="/invoices/quick-invoice" replace />} />
                      {/* Canonical Quick Invoice Route */}
                      <Route path="/invoices/quick-invoice" element={<QuickCheckout />} />
                      {/* Fallback redirect for legacy /invoices/quick-checkout */}
                      <Route path="/invoices/quick-checkout" element={<Navigate to="/invoices/quick-invoice" replace />} />
                      <Route path="/invoices" element={<Invoices />} />
                      <Route path="/invoices/create" element={<Navigate to="/invoices/quick-invoice" replace />} />
                      {/* Legacy routes redirect to centralized invoices list */}
                      <Route path="/invoices/:id" element={<Navigate to="/invoices" replace />} />
                      <Route path="/invoices/:id/edit" element={<Navigate to="/invoices" replace />} />
                      <Route path="/products" element={<Products />} />
                      <Route path="/products/barcode-labels" element={<BarcodeLabels />} />
                      <Route path="/product-category" element={<Categories />} />
                      <Route path="/suppliers" element={<Suppliers />} />
                      <Route path="/grn" element={<GRN />} />
                      <Route path="/customers" element={<Customers />} />
                      {/* Decommissioned Route: /financial-reports redirects to invoices */}
                      <Route path="/financial-reports" element={<Navigate to="/invoices" replace />} />
                      <Route path="/settings" element={<Settings />} />
                      <Route path="/help" element={<Help />} />
                      <Route path="*" element={<NotFound />} />
                    </Route>
                  </Routes>
                </ErrorBoundary>
              </LoadingProvider>
            </BrowserRouter>
        </SidebarProvider>
        </CatalogProvider>
      </AuthProvider>
    </>
  );
};

const App = () => (
  <QueryClientProvider client={queryClient}>
    <TooltipProvider>
      <ThemeProvider>
        <AppContent />
      </ThemeProvider>
      <ToastContainer
        position="top-right"
        autoClose={3000}
        hideProgressBar={false}
        newestOnTop
        closeOnClick
        pauseOnFocusLoss
        draggable
        pauseOnHover
        theme="dark"
        toastClassName="rounded-xl shadow-lg"
      />
    </TooltipProvider>
  </QueryClientProvider>
);

initVersionCheck();

createRoot(document.getElementById("root")!).render(<App />);