import { useEffect } from "react";
import {
  Switch,
  Route,
  Router as WouterRouter,
  useLocation,
} from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";

import { useGetMe, getGetMeQueryKey } from "@workspace/api-client-react";
import { Skeleton } from "@/components/ui/skeleton";

import NotFound from "@/pages/not-found";
import Dashboard from "@/pages/dashboard";
import TenantsList from "@/pages/tenants/list";
import NewTenant from "@/pages/tenants/new";
import TenantDetail from "@/pages/tenants/detail";
import ScanDetail from "@/pages/scans/detail";
import FindingDetail from "@/pages/findings/detail";
import AccessPending from "@/pages/access-pending";
import ExternalList from "@/pages/external/list";
import NewExternal from "@/pages/external/new";
import ExternalDetail from "@/pages/external/detail";
import ExternalScanDetail from "@/pages/external-scans/detail";
import SecurityCenter from "@/pages/security-center";
import AdminConsole from "@/pages/admin-console";
import PhishingCampaigns from "@/pages/phishing/campaigns";
import CampaignDetail from "@/pages/phishing/campaign-detail";
import PhishingTemplates from "@/pages/phishing/templates";
import PhishingEmployees from "@/pages/phishing/employees";
import PhishingTraining from "@/pages/phishing/training";
import PhishingCapture from "@/pages/phishing/capture";
import PhishingSmtp from "@/pages/phishing/smtp";
import AwarenessModulesList from "@/pages/awareness/list";
import AwarenessModuleDetail from "@/pages/awareness/module-detail";
import ProbesList from "@/pages/probes";
import ProbeDetail from "@/pages/probes/detail";
import ProbeScanDetail from "@/pages/probes/scan-detail";
import AlertsList from "@/pages/alerts/list";
import AlertDetailPage from "@/pages/alerts/detail";
import AlertPoliciesPage from "@/pages/alerts/policies";
import PostureDashboard from "@/pages/posture";
import PostureAreaDetail from "@/pages/posture/area";
import ConditionalAccessPage from "@/pages/posture/conditional-access";
import LibrariesManager from "@/pages/libraries";
import StorageOverview from "@/pages/storage";
import GovernanceCatalog from "@/pages/governance";
import EntraAdminsPage from "@/pages/entra-admins";

import { AppShell } from "@/components/layout/app-shell";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      gcTime: 5 * 60_000,
      refetchOnWindowFocus: false,
      refetchOnReconnect: false,
      retry: 1,
    },
    mutations: {
      retry: 0,
    },
  },
});

// Sem sessão válida (cookie de SSO emitido pelo Helpdesk), o Audit não tem
// tela de login própria — quem autentica é o Helpdesk. Manda de volta para a
// raiz do domínio (fora da SPA, por isso window.location e não o router).
function bounceToHelpdesk() {
  window.location.href = "/";
}

function HomeRoute() {
  const [, setLocation] = useLocation();
  const { data: me, isLoading, error } = useGetMe({
    query: { queryKey: getGetMeQueryKey(), retry: 0 },
  });

  useEffect(() => {
    if (isLoading) return;
    if (me && !error) {
      setLocation("/dashboard");
    } else {
      bounceToHelpdesk();
    }
  }, [isLoading, me, error, setLocation]);

  return (
    <div className="min-h-screen flex items-center justify-center p-6">
      <Skeleton className="h-8 w-48" />
    </div>
  );
}

function GatedShell({
  children,
  requireSuperAdmin = false,
}: {
  children: React.ReactNode;
  requireSuperAdmin?: boolean;
}) {
  const [, setLocation] = useLocation();
  const { data: me, isLoading, error } = useGetMe({
    query: { queryKey: getGetMeQueryKey(), retry: 0 },
  });

  if (isLoading) {
    return (
      <div className="min-h-screen flex items-center justify-center p-6">
        <div className="space-y-3 w-full max-w-md">
          <Skeleton className="h-8 w-48" />
          <Skeleton className="h-32 w-full" />
        </div>
      </div>
    );
  }

  if (error || !me) {
    // Sem sessão válida — volta pro Home, que faz o bounce pro Helpdesk.
    return <RedirectTo to="/" setLocation={setLocation} />;
  }

  if (me.status !== "active") {
    return <AccessPending status={me.status as "pending" | "blocked"} me={me} />;
  }

  if (requireSuperAdmin && me.role !== "super_admin") {
    return (
      <AppShell isSuperAdmin={false} me={me}>
        <div className="text-center py-16">
          <p className="text-muted-foreground">
            Você não tem permissão para acessar esta área.
          </p>
        </div>
      </AppShell>
    );
  }

  return (
    <AppShell isSuperAdmin={me.role === "super_admin"} me={me}>
      {children}
    </AppShell>
  );
}

function AuthenticatedRoute({
  children,
  requireSuperAdmin = false,
}: {
  children: React.ReactNode;
  requireSuperAdmin?: boolean;
}) {
  return <GatedShell requireSuperAdmin={requireSuperAdmin}>{children}</GatedShell>;
}

function RedirectTo({
  to,
  setLocation: providedSetLocation,
}: {
  to: string;
  setLocation?: (path: string) => void;
}) {
  const [, defaultSetLocation] = useLocation();
  const setLocation = providedSetLocation ?? defaultSetLocation;
  useEffect(() => {
    setLocation(to);
  }, [setLocation, to]);
  return null;
}

function Router() {
  return (
    <Switch>
      <Route path="/" component={HomeRoute} />

      <Route path="/dashboard">
        <AuthenticatedRoute>
          <Dashboard />
        </AuthenticatedRoute>
      </Route>

      <Route path="/security-center">
        <AuthenticatedRoute>
          <SecurityCenter />
        </AuthenticatedRoute>
      </Route>

      <Route path="/tenants">
        <AuthenticatedRoute>
          <TenantsList />
        </AuthenticatedRoute>
      </Route>

      <Route path="/tenants/new">
        <AuthenticatedRoute>
          <NewTenant />
        </AuthenticatedRoute>
      </Route>

      <Route path="/tenants/:tenantId">
        {(params) => (
          <AuthenticatedRoute>
            <TenantDetail tenantId={params.tenantId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/scans/:scanId">
        {(params) => (
          <AuthenticatedRoute>
            <ScanDetail scanId={params.scanId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/findings/:findingId">
        {(params) => (
          <AuthenticatedRoute>
            <FindingDetail findingId={params.findingId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/admin-console">
        <AuthenticatedRoute>
          <AdminConsole />
        </AuthenticatedRoute>
      </Route>

      <Route path="/external">
        <AuthenticatedRoute>
          <ExternalList />
        </AuthenticatedRoute>
      </Route>

      <Route path="/external/new">
        <AuthenticatedRoute>
          <NewExternal />
        </AuthenticatedRoute>
      </Route>

      <Route path="/external/:assetId">
        {(params) => (
          <AuthenticatedRoute>
            <ExternalDetail assetId={params.assetId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/external-scans/:scanId">
        {(params) => (
          <AuthenticatedRoute>
            <ExternalScanDetail scanId={params.scanId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/phishing">
        <AuthenticatedRoute>
          <PhishingCampaigns />
        </AuthenticatedRoute>
      </Route>

      <Route path="/phishing/campaigns/:campaignId">
        {(params) => (
          <AuthenticatedRoute>
            <CampaignDetail campaignId={params.campaignId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/phishing/templates">
        <AuthenticatedRoute>
          <PhishingTemplates />
        </AuthenticatedRoute>
      </Route>

      <Route path="/phishing/employees">
        <AuthenticatedRoute>
          <PhishingEmployees />
        </AuthenticatedRoute>
      </Route>

      <Route path="/phishing/smtp">
        <AuthenticatedRoute>
          <PhishingSmtp />
        </AuthenticatedRoute>
      </Route>

      {/* Capture page: public (fake login form, no auth required) */}
      <Route path="/phishing/capture/:token">
        {(params) => <PhishingCapture token={params.token as string} />}
      </Route>

      {/* Training page: public (no auth required) */}
      <Route path="/phishing/training/:token">
        {(params) => <PhishingTraining token={params.token as string} />}
      </Route>

      <Route path="/probes">
        <AuthenticatedRoute>
          <ProbesList />
        </AuthenticatedRoute>
      </Route>

      <Route path="/probes/:probeId">
        {(params) => (
          <AuthenticatedRoute>
            <ProbeDetail probeId={params.probeId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/probe-scans/:scanId">
        {(params) => (
          <AuthenticatedRoute>
            <ProbeScanDetail scanId={params.scanId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/posture">
        <AuthenticatedRoute>
          <PostureDashboard />
        </AuthenticatedRoute>
      </Route>

      <Route path="/libraries">
        <AuthenticatedRoute>
          <LibrariesManager />
        </AuthenticatedRoute>
      </Route>

      <Route path="/storage">
        <AuthenticatedRoute>
          <StorageOverview />
        </AuthenticatedRoute>
      </Route>

      <Route path="/governance">
        <AuthenticatedRoute>
          <GovernanceCatalog />
        </AuthenticatedRoute>
      </Route>

      <Route path="/entra-admins">
        <AuthenticatedRoute>
          <EntraAdminsPage />
        </AuthenticatedRoute>
      </Route>

      <Route path="/posture/conditional-access">
        <AuthenticatedRoute>
          <ConditionalAccessPage />
        </AuthenticatedRoute>
      </Route>

      <Route path="/posture/:area">
        {(params) => (
          <AuthenticatedRoute>
            <PostureAreaDetail area={params.area as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/alerts">
        <AuthenticatedRoute>
          <AlertsList />
        </AuthenticatedRoute>
      </Route>

      <Route path="/alerts/policies">
        <AuthenticatedRoute>
          <AlertPoliciesPage />
        </AuthenticatedRoute>
      </Route>

      <Route path="/alerts/:alertId">
        {(params) => (
          <AuthenticatedRoute>
            <AlertDetailPage alertId={params.alertId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      <Route path="/awareness">
        <AuthenticatedRoute>
          <AwarenessModulesList />
        </AuthenticatedRoute>
      </Route>

      <Route path="/awareness/:moduleId">
        {(params) => (
          <AuthenticatedRoute>
            <AwarenessModuleDetail moduleId={params.moduleId as string} />
          </AuthenticatedRoute>
        )}
      </Route>

      {/* Redirects para rotas removidas */}
      <Route path="/firewalls/:rest*">
        <RedirectTo to="/probes" />
      </Route>
      <Route path="/servers/:rest*">
        <RedirectTo to="/probes" />
      </Route>
      <Route path="/firewall-scans/:rest*">
        <RedirectTo to="/probes" />
      </Route>
      <Route path="/server-scans/:rest*">
        <RedirectTo to="/probes" />
      </Route>

      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  const basePath = import.meta.env.BASE_URL.replace(/\/$/, "");

  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={basePath}>
          <Router />
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
