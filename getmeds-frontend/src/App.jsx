import React from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { useAuth } from './hooks/useAuth';
import { useDebug } from './context/DebugContext';
import Layout from './components/layout/Layout';

// Pages
import LoginPage from './pages/LoginPage';
import DashboardPage from './pages/DashboardPage';
import AnnouncementsPage from './pages/AnnouncementsPage';
import MedrepDashboardPage from './pages/medrep/MedrepDashboardPage';
import NewOrderPage from './pages/medrep/NewOrderPage';
import MyOrdersPage from './pages/medrep/MyOrdersPage';
import OrderDetailPage from './pages/OrderDetailPage';
import TeamPerformancePage from './pages/management/TeamPerformancePage';
import FinanceQueuePage from './pages/finance/FinanceQueuePage';
import PaymentHistoryPage from './pages/finance/PaymentHistoryPage';
import DispatchQueuePage from './pages/dispatch/DispatchQueuePage';
import DispatchHistoryPage from './pages/dispatch/DispatchHistoryPage';
import DrLedgerPage from './pages/dispatch/DrLedgerPage';
import PharmacyQueuePage from './pages/dispatch/PharmacyQueuePage';
import ManagementDashboardPage from './pages/management/ManagementDashboardPage';
import ApprovalQueuePage from './pages/management/ApprovalQueuePage';
import ExceptionHubPage from './pages/management/ExceptionHubPage';
import ClientsPage from './pages/management/ClientsPage';
import SalespersonMappingPage from './pages/management/SalespersonMappingPage';
import PendingCustomersPage from './pages/management/PendingCustomersPage';
import RefundsPage from './pages/finance/RefundsPage';
import RefundRequestsPage from './pages/management/RefundRequestsPage';
import ReturnChecksPage from './pages/dispatch/ReturnChecksPage';
import UsersPage from './pages/admin/UsersPage';
import ZohoSyncHealthPage from './pages/admin/ZohoSyncHealthPage';
import KpiPage from './pages/admin/KpiPage';
import SalesPerformancePage from './pages/admin/SalesPerformancePage';
// ADMIN OVERVIEW MOCK (Oct 14, 2026): try-out page, only routed when VITE_ADMIN_OVERVIEW_MOCK=true.
import AdminOverviewMockPage from './pages/admin/AdminOverviewMockPage';
// KPI SCORECARD (try-out, Oct 21, 2026): NZSD and HRR; only routed when VITE_KPI_SCORECARD=true.
import KpiScorecardPage from './pages/admin/KpiScorecardPage';
import InventoryPage from './pages/admin/InventoryPage';
// Dec 3, 2026: Marketing Activities (MKTG form → email approvals → Zoho Books journals); only routed
// when VITE_MARKETING_ACTIVITIES=true. The approval page is public: the emailed token is the credential.
import MarketingListPage from './pages/marketing/MarketingListPage';
import MarketingFormPage from './pages/marketing/MarketingFormPage';
import MarketingDetailPage from './pages/marketing/MarketingDetailPage';
import MaApprovalPage from './pages/marketing/MaApprovalPage';
import ClientTargetsPage from './pages/marketing/ClientTargetsPage';
import MarketingApproversPage from './pages/admin/MarketingApproversPage';
// Dec 4, 2026: the Error log — the real problem behind each ERR-XXXXXX reference users are shown.
import ErrorLogPage from './pages/admin/ErrorLogPage';
// Dec 6, 2026: org change requests: Heads propose, Admin approves.
import OrgChangesPage from './pages/OrgChangesPage';
import TestModePage from './pages/TestModePage';
import ProfilePage from './pages/ProfilePage';
import SessionLoading from './components/ui/SessionLoading';
import AccountSetupPage from './pages/AccountSetupPage';

const MARKETING_ON = import.meta.env.VITE_MARKETING_ACTIVITIES === 'true';

const ProtectedRoute = ({ children, allowedRoles }) => {
  const { user } = useAuth();
  const { isDebug } = useDebug();
  
  if (!user) {
    return <Navigate to="/" replace />;
  }
  
  const role = (user.role || '').toLowerCase();
  const isTestMode = import.meta.env.VITE_TEST_MODE === 'true' || isDebug;

  // In Test Mode, allow simultaneous access to all views and transaction pages
  if (isTestMode) {
    return children;
  }
  
  const normalizedAllowedRoles = allowedRoles ? allowedRoles.map(r => r.toLowerCase()) : [];

  if (allowedRoles && !normalizedAllowedRoles.includes(role)) {
    return <Navigate to="/dashboard" replace />;
  }
  
  return children;
};

function App() {
  const { user, isLoading, connectionError, logout } = useAuth();

  // Wait for the saved login to be checked before choosing a page. Routes drawn
  // earlier saw no user and redirected to the login screen, then to the dashboard.
  if (isLoading) return <SessionLoading connectionError={connectionError} onSignOut={logout} />;

  // Dec 4, 2026: an account that owes a new password or 2FA setup sees only that screen until it
  // is done (the backend refuses everything else meanwhile, middleware/auth.js).
  if (user && (user.must_change_password || (user.totp_required && !user.totp_enabled))) return <AccountSetupPage />;

  return (
    <BrowserRouter>
      <Routes>
        <Route path="/" element={user ? <Navigate to="/dashboard" replace /> : <LoginPage />} />
        {/* Dec 7, 2026: sign in to another account while one is in use (the account switcher). */}
        <Route path="/signin" element={<LoginPage />} />

        {/* Sep 11, 2026: self-service sign-up was removed — accounts are
            created by an admin on /admin/users. The old URL goes to the login
            page rather than a blank screen, since it may still be bookmarked
            or linked from somewhere. */}
        <Route path="/signup" element={<Navigate to="/" replace />} />

        {/* Dec 3, 2026: an approver's emailed link. No login and no app layout: the token is the credential. */}
        {MARKETING_ON && <Route path="/ma-approval/:token" element={<MaApprovalPage />} />}

        <Route element={<Layout />}>
          {/* Sep 2, 2026: was reachable by URL to anyone, signed in or not.
              Not exploitable — the backend refuses /api/test/* whenever
              NODE_ENV=production — but an anonymous visitor could still load
              the page and read what it describes. ProtectedRoute with no
              allowedRoles requires a session and nothing more, deliberately:
              restricting it by role would lock out the MedReps who run the
              gated test flow, which is what the page is for. */}
          <Route
            path="/test-mode"
            element={
              <ProtectedRoute>
                <TestModePage />
              </ProtectedRoute>
            }
          />
          <Route path="/dashboard" element={<DashboardPage />} />

          {/* Sep 5, 2026: Profile Settings — every signed-in role edits
              their own account here, so no allowedRoles restriction: the
              only requirement is a session, same as /test-mode above. */}
          <Route
            path="/profile"
            element={
              <ProtectedRoute>
                <ProfilePage />
              </ProtectedRoute>
            }
          />

          {/* Sep 28, 2026: the dedicated home for Dispatch's stock
              announcements — reached from the sidebar, the dashboard link, or
              the post-login popup's "View all". Available to all authenticated
              roles so team leads, admins, etc. never get bounced back to dashboard. */}
          <Route
            path="/announcements"
            element={
              <ProtectedRoute>
                <AnnouncementsPage />
              </ProtectedRoute>
            }
          />

          {/* MedRep Routes */}
          <Route 
            path="/medrep/dashboard" 
            element={
              <ProtectedRoute allowedRoles={['medrep']}>
                <MedrepDashboardPage />
              </ProtectedRoute>
            } 
          />
          {/* Sep 5, 2026: management can create a real order for a
              registered MedRep (pilot use) — see orders.controller.js's
              resolveOrderMedrep. Without 'management' here, ProtectedRoute
              silently bounced them to /dashboard and the form never
              rendered, even though the backend was already wired for it. */}
          {/* Sep 9, 2026: 'admin' added — see orders.routes.js. This route
              guard is the one that decides whether the page renders at all, so
              opening the backend without it would have looked, from the
              browser, exactly like nothing had changed. */}
          {/* Sep 22, 2026: 'team_lead' added — same reasoning, see
              orders.routes.js's create/submit and orders.controller.js's
              resolveOrderMedrep/getMedreps team_lead branches. */}
          <Route
            path="/orders/new"
            element={
              <ProtectedRoute allowedRoles={['medrep', 'management', 'admin', 'team_lead']}>
                <NewOrderPage />
              </ProtectedRoute>
            }
          />
          <Route path="/orders" element={<MyOrdersPage />} />
          <Route path="/orders/:id" element={<OrderDetailPage />} />
          
          {/* Finance Routes */}
          <Route 
            path="/finance" 
            element={
              <ProtectedRoute allowedRoles={['finance', 'management', 'admin']}>
                <FinanceQueuePage />
              </ProtectedRoute>
            } 
          />
          <Route
            path="/finance/history"
            element={
              <ProtectedRoute allowedRoles={['finance', 'management', 'admin']}>
                <PaymentHistoryPage />
              </ProtectedRoute>
            }
          />
          {/* Dispatch Routes */}
          <Route 
            path="/dispatch" 
            element={
              <ProtectedRoute allowedRoles={['dispatch', 'management', 'admin']}>
                <DispatchQueuePage />
              </ProtectedRoute>
            } 
          />
          {/* Sep 25, 2026: prescription verification, ahead of Finance. */}
          <Route
            path="/dispatch/pharmacy"
            element={
              <ProtectedRoute allowedRoles={['dispatch', 'management', 'admin']}>
                <PharmacyQueuePage />
              </ProtectedRoute>
            }
          />
          {/* Oct 23, 2026: refunds Management approved where the goods are coming back: Dispatch checks the items. */}
          <Route
            path="/dispatch/return-checks"
            element={
              <ProtectedRoute allowedRoles={['dispatch', 'admin']}>
                <ReturnChecksPage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/dispatch/history"
            element={
              <ProtectedRoute allowedRoles={['dispatch', 'management', 'admin']}>
                <DispatchHistoryPage />
              </ProtectedRoute>
            } 
          />
          {import.meta.env.VITE_DR_WORKFLOW === 'true' && (
            <Route
              path="/dispatch/dr-ledger"
              element={
                <ProtectedRoute allowedRoles={['dispatch', 'management', 'admin']}>
                  <DrLedgerPage />
                </ProtectedRoute>
              }
            />
          )}
          
          {/* Management Routes */}
          <Route
            path="/management"
            element={
              <ProtectedRoute allowedRoles={['management', 'admin']}>
                <ManagementDashboardPage />
              </ProtectedRoute>
            }
          />
          {/* Sep 21, 2026: Team Lead's own dashboard — the same component as
              /management above. That page is already almost entirely
              view-only (the only writes on it are the two Zoho-sync
              buttons, which the component itself hides for this role); the
              backend scopes /api/management/summary and /orders to this
              account's assigned MedReps instead of a division whenever the
              caller is 'team_lead'. See management.controller.js /
              services/teamScopeService.js. */}
          <Route
            path="/team-lead"
            element={
              <ProtectedRoute allowedRoles={['team_lead', 'management', 'admin']}>
                <ManagementDashboardPage />
              </ProtectedRoute>
            }
          />
          {/* Nov 9, 2026: Team performance — each member's KPI and dashboard (view only). */}
          <Route
            path="/team-lead/performance"
            element={
              <ProtectedRoute allowedRoles={['team_lead']}>
                <TeamPerformancePage />
              </ProtectedRoute>
            }
          />
          {/* Sep 7, 2026: MedRep-submitted orders wait here for Management
              to approve/reject before syncing to Zoho — see
              orders.controller.js's submit()/approve()/reject(). */}
          <Route
            path="/management/approvals"
            element={
              <ProtectedRoute allowedRoles={['management', 'admin']}>
                <ApprovalQueuePage />
              </ProtectedRoute>
            }
          />
          <Route
            path="/management/exceptions"
            element={
              <ProtectedRoute allowedRoles={['management', 'admin']}>
                <ExceptionHubPage />
              </ProtectedRoute>
            }
          />
          {/* Sep 10, 2026: who owns the Sales Orders imported from Zoho.
              Management AND admin — the sales leads are the ones who know
              which rep is which, so this is deliberately not admin-only. */}
          <Route
            path="/management/order-ownership"
            element={
              <ProtectedRoute allowedRoles={['management', 'admin']}>
                <SalespersonMappingPage />
              </ProtectedRoute>
            }
          />
          {/* Sep 11, 2026: which divisions each manager covers. The route is
              open to management so the full-access manager can hand out
              access; the SERVER refuses a division-scoped manager, which is
              the check that matters — a restricted manager who could edit
              scopes could lift their own restriction. */}
          {/* Sep 11, 2026: customers saved here that Zoho has not accepted
              yet. Admin and management — a MedRep can create one, but pushing
              it to Zoho is not their call. */}
          <Route
            path="/management/pending-customers"
            element={
              <ProtectedRoute allowedRoles={['management', 'admin']}>
                <PendingCustomersPage />
              </ProtectedRoute>
            }
          />
          {/* Oct 5, 2026: refunds owed on paid drafts that were cancelled and kept on record.
              Finance and Admin record them; Management reads the list. */}
          <Route
            path="/finance/refunds"
            element={
              <ProtectedRoute allowedRoles={['finance', 'admin', 'management']}>
                <RefundsPage />
              </ProtectedRoute>
            }
          />
          {/* Oct 22, 2026: Management decides refund requests on orders already paid for and in Zoho. */}
          <Route
            path="/management/refund-requests"
            element={
              <ProtectedRoute allowedRoles={['management', 'admin']}>
                <RefundRequestsPage />
              </ProtectedRoute>
            }
          />
          {/* Sep 26, 2026: Manager Access moved into User Management > Management (Approval). */}
          <Route path="/management/manager-scopes" element={<Navigate to="/admin/users" replace />} />
          <Route
            path="/management/clients"
            element={
              <ProtectedRoute allowedRoles={['management', 'admin']}>
                <ClientsPage />
              </ProtectedRoute>
            }
          />

          {/* Nov 12, 2026: the Clients Directory for MedReps and Team Leads. Same page as
              /management/clients; it reads the viewer's role and drops every edit and sync
              control for these two (ClientsPage.jsx's readOnly), and the server narrows the
              data to match (customers.controller.js's SALES_VISIBLE_FIELDS). */}
          <Route
            path="/clients"
            element={
              // Nov 14, 2026: Dispatch too (Pharmacy backtracks clients' orders and prescriptions).
              <ProtectedRoute allowedRoles={['medrep', 'team_lead', 'dispatch']}>
                <ClientsPage />
              </ProtectedRoute>
            }
          />

          {/* Dec 3, 2026: Marketing Activities. The server decides who sees which MA. */}
          {MARKETING_ON && (
            <>
              <Route path="/marketing" element={<ProtectedRoute allowedRoles={['medrep', 'team_lead', 'management', 'admin', 'finance', 'dispatch']}><MarketingListPage /></ProtectedRoute>} />
              <Route path="/marketing/client-targets" element={<ProtectedRoute allowedRoles={['medrep', 'team_lead', 'management', 'admin', 'finance', 'dispatch']}><ClientTargetsPage /></ProtectedRoute>} />
              <Route path="/marketing/new" element={<ProtectedRoute allowedRoles={['medrep', 'team_lead', 'management', 'admin']}><MarketingFormPage /></ProtectedRoute>} />
              {/* Dec 4, 2026: the requester edits a returned MA and resubmits it (the server checks it is theirs and returned). */}
              <Route path="/marketing/:id/review" element={<ProtectedRoute allowedRoles={['medrep', 'team_lead', 'management', 'admin', 'finance', 'dispatch']}><MarketingFormPage /></ProtectedRoute>} />
              <Route path="/marketing/:id/edit" element={<ProtectedRoute allowedRoles={['medrep', 'team_lead', 'management', 'admin']}><MarketingFormPage /></ProtectedRoute>} />
              <Route path="/marketing/:id" element={<ProtectedRoute allowedRoles={['medrep', 'team_lead', 'management', 'admin', 'finance', 'dispatch']}><MarketingDetailPage /></ProtectedRoute>} />
              <Route path="/admin/marketing-approvers" element={<ProtectedRoute allowedRoles={['admin']}><MarketingApproversPage /></ProtectedRoute>} />
            </>
          )}

          {/* Admin Routes */}
          <Route path="/admin/error-log" element={<ProtectedRoute allowedRoles={['admin']}><ErrorLogPage /></ProtectedRoute>} />
          <Route path="/org-changes" element={<ProtectedRoute><OrgChangesPage /></ProtectedRoute>} />
          <Route
            path="/admin/users"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <UsersPage />
              </ProtectedRoute>
            }
          />
          {/* Sep 9, 2026: surfaces the Zoho sync retry outbox that
              admin.controller.js's getZohoQueue/retryZohoQueue already
              exposed but nothing in the app ever showed — see
              ZohoSyncHealthPage.jsx. Admin-only, matching admin.routes.js's
              isAdmin gate on the underlying API. */}
          <Route
            path="/admin/zoho-sync"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <ZohoSyncHealthPage />
              </ProtectedRoute>
            }
          />
          {/* Oct 5, 2026: Sales KPIs and targets (Aaron sheet 13.1.2). The API is off
              unless GETMEDS_KPI_PAGE=true; the page then says it is switched off. */}
          <Route
            path="/admin/kpi"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <KpiPage />
              </ProtectedRoute>
            }
          />
          {/* Oct 20, 2026: the sales team's sheet as a page (Aaron sheet 13.6.6). Same switch as Sales KPIs. */}
          <Route
            path="/admin/sales-performance"
            element={
              <ProtectedRoute allowedRoles={['admin']}>
                <SalesPerformancePage />
              </ProtectedRoute>
            }
          />
          {/* ADMIN OVERVIEW MOCK (Oct 14, 2026): live, read-only numbers (GET /api/admin-overview), Admin only.
              Remove this route with the page if the design is not approved. */}
          {import.meta.env.VITE_KPI_SCORECARD === 'true' && (
            <Route
              path="/admin/kpi-scorecard/:tab?"
              element={
                <ProtectedRoute allowedRoles={['admin']}>
                  <KpiScorecardPage />
                </ProtectedRoute>
              }
            />
          )}
          {import.meta.env.VITE_ADMIN_OVERVIEW_MOCK === 'true' && (
            <Route
              path="/admin/overview-mock"
              element={
                <ProtectedRoute allowedRoles={['admin']}>
                  <AdminOverviewMockPage />
                </ProtectedRoute>
              }
            />
          )}
          <Route
            path="/inventory"
            element={
              <ProtectedRoute allowedRoles={['admin', 'management', 'dispatch']}>
                <InventoryPage />
              </ProtectedRoute>
            } 
          />
          <Route 
            path="/admin/inventory" 
            element={
              <ProtectedRoute allowedRoles={['admin', 'management', 'dispatch']}>
                <InventoryPage />
              </ProtectedRoute>
            } 
          />
        </Route>
      </Routes>
    </BrowserRouter>
  );
}

export default App;
