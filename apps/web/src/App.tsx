import { useEffect, useRef } from 'react';
import { tOutside } from "@/contexts/LanguageContext";
import { Route, Switch, Router as WouterRouter, useLocation } from 'wouter';
import { QueryClient, QueryClientProvider, MutationCache, QueryCache } from '@tanstack/react-query';
import { ApiError } from '@/lib/api';
import { notifyRateLimited, rateLimitedSecondsOf } from '@/lib/rateLimit';
import { retryRead } from '@/lib/queryRetry';
import { openingVatRefusalTitle, refusalOf } from '@/lib/openingVatRefusals';
import { whtCorrectionRefusalTitle } from '@/lib/whtCorrectionRefusals';
import { toast } from '@/hooks/use-toast';
import { Toaster } from '@/components/ui/toaster';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Layout } from '@/components/Layout';
import { DemoBanner } from '@/components/DemoBanner';
import { PeriodClosedDialog } from '@/components/PeriodClosedDialog';
import { AuthProvider, awaitingReview, useAuth } from '@/contexts/AuthContext';
import { LanguageProvider } from '@/contexts/LanguageContext';

import Login from '@/pages/Login';
import ComingSoon from '@/pages/ComingSoon';
import Integrations from '@/pages/Integrations';
import Signup from '@/pages/Signup';
import VerificationStatus from '@/pages/VerificationStatus';
import AcceptInvite from '@/pages/AcceptInvite';
import OperatorReview from '@/pages/OperatorReview';
import Dashboard from '@/pages/Dashboard';
import Transactions from '@/pages/Transactions';
import TransactionReview from '@/pages/TransactionReview';
import Recurring from '@/pages/Recurring';
import Findings from '@/pages/Findings';
import Categorize from '@/pages/Categorize';
import Upload from '@/pages/Upload';
import VatReport from '@/pages/VatReport';
import ZakatReport from '@/pages/ZakatReport';
// Phase 16 (2026-10-04): Saudi tax — the Zakat classification, income tax, one computation, withholding tax, the obligations calendar.
import ZakatClassification from '@/pages/ZakatClassification';
import IncomeTax from '@/pages/IncomeTax';
import TaxComputationDetail from '@/pages/TaxComputationDetail';
import WithholdingTax from '@/pages/WithholdingTax';
import TaxObligations from '@/pages/TaxObligations';
// Phase 17 (2026-10-04): Treasury — the cash position, liquidity, the forecast, payment scheduling, funding.
import Treasury from '@/pages/Treasury';
import Categories from '@/pages/Categories';
import Customers from '@/pages/Customers';
import CustomerDetail from '@/pages/CustomerDetail';
// Batch 1B Phase F (2026-09-17): payments/allocations, the customer statement
// and bank matching — the UI for the D-4 payment core.
import CustomerStatement from '@/pages/CustomerStatement';
import Payments from '@/pages/Payments';
import BankMatching from '@/pages/BankMatching';
import BankStatements from '@/pages/BankStatements';
import BankReconciliation from '@/pages/BankReconciliation';
import BankReconciliations from '@/pages/BankReconciliations';
import BankTransfers from '@/pages/BankTransfers';
import CashPosition from '@/pages/CashPosition';
// Both BUILT (M21) — real routes, real persistence. The last two façades the
// 2026-08-20 audit found are gone; `KNOWN_UNBACKED` is now empty.
import Quotations from '@/pages/Quotations';
import PurchaseOrders from '@/pages/PurchaseOrders';
import Invoices from '@/pages/Invoices';
import CreditNotes from '@/pages/CreditNotes';
import Vendors from '@/pages/Vendors';
import VendorDetail from '@/pages/VendorDetail';
import Bills from '@/pages/Bills';
import JournalEntries from '@/pages/JournalEntries';
import UnclassifiedEntries from '@/pages/UnclassifiedEntries';
import Employees from '@/pages/Employees';
import Payroll from '@/pages/Payroll';
import Assets from '@/pages/Assets';
import AssetDetail from '@/pages/AssetDetail';
import IncomeTaxPool from '@/pages/IncomeTaxPool';
import VatCapitalAssets from '@/pages/VatCapitalAssets';
import FixedAssetReport from '@/pages/FixedAssetReport';
import RecognitionSchedules from '@/pages/RecognitionSchedules';
import SupplierPayments from '@/pages/SupplierPayments';
import SupplierStatements from '@/pages/SupplierStatements';
import SupplierCreditNotes from '@/pages/SupplierCreditNotes';
import Products from '@/pages/Products';
import BankAccounts from '@/pages/BankAccounts';
import Budgets from '@/pages/Budgets';
import BudgetDetail from '@/pages/BudgetDetail';
import UserManagement from '@/pages/UserManagement';
import CompanySettings from '@/pages/CompanySettings';
import InvoiceDetail from '@/pages/InvoiceDetail';
import ClosedMonths from '@/pages/ClosedMonths';
// Batch 1C (2026-09-20): the migration workspace — staging, validation, the
// opening trial balance, R1–R10, commit and Policy C reversal, over the
// existing backend only.
import Migration from '@/pages/Migration';
import MigrationWorkspace from '@/pages/MigrationWorkspace';
import AuditTrail from '@/pages/AuditTrail';
import ZatcaOnboarding from '@/pages/ZatcaOnboarding';
import Approvals from '@/pages/Approvals';
import ChangePassword from '@/pages/ChangePassword';
import SecuritySessions from '@/pages/SecuritySessions';
import SecurityTwoStep from '@/pages/SecurityTwoStep';
import SecuritySettings from '@/pages/SecuritySettings';
import SecondFactor from '@/pages/SecondFactor';
import TrialBalance from '@/pages/TrialBalance';
import IncomeStatement from '@/pages/IncomeStatement';
import BalanceSheet from '@/pages/BalanceSheet';
import CashFlow from '@/pages/CashFlow';
import ArAging from '@/pages/ArAging';
import InvoiceSummary from '@/pages/InvoiceSummary';
import ApAging from '@/pages/ApAging';
import PayrollReport from '@/pages/PayrollReport';
import AssetSchedule from '@/pages/AssetSchedule';
// Scanner review page
import ScanReview from '@/pages/ScanReview';
import Expenses from '@/pages/Expenses';
import VatEvidence from '@/pages/VatEvidence';
// Reports Hub + new report pages
import ReportsHub from '@/pages/ReportsHub';
import FinanceHub from '@/pages/FinanceHub';
import Analytics from '@/pages/Analytics';
import JournalReport from '@/pages/reports/JournalReport';
import JournalLinesDataset from '@/pages/reports/JournalLinesDataset';
import ReportBuilder from '@/pages/reports/ReportBuilder';
import SavedReports from '@/pages/reports/SavedReports';
import ReportDeliveries from '@/pages/reports/ReportDeliveries';
import { CashMovementsDataset, PurchaseDocumentsDataset, SalesDocumentsDataset, VatLinesDataset } from '@/pages/reports/Datasets';
import AccountStatement from '@/pages/reports/AccountStatement';
import AccountSummary from '@/pages/reports/AccountSummary';
import GeneralLedger from '@/pages/reports/GeneralLedger';
import CustomerLedger from '@/pages/reports/CustomerLedger';
import OwnerEquity from '@/pages/reports/OwnerEquity';
import TaxJournalEntries from '@/pages/reports/TaxJournalEntries';
import ActivityReport from '@/pages/reports/ActivityReport';
import AgingReports from '@/pages/reports/AgingReports';
import NotFound from '@/pages/not-found';

/**
 * 🔴 EVERY SERVER REFUSAL IS SURFACED HERE (QA audit, B2).
 *
 * `new QueryClient()` carries no default error handling, so a mutation whose
 * `onError` was omitted failed SILENTLY: the observed case was
 * `POST /api/customers → 400`, dialog left open, zero `[role=alert]` elements,
 * no toast, nothing. The server's validation was correct and the user could
 * not tell the request had even been sent — indistinguishable from a frozen UI,
 * so the only rational response is to retry forever.
 *
 * Fixed at the MUTATION CACHE rather than per form: this is the write-boundary
 * rule applied to error surfacing. Per-form `onError` is per-form review, and a
 * new form starts at zero — which is exactly how this happened. A form may
 * still define its own `onError` for bespoke handling; that simply overrides
 * this default, so nothing here removes an existing behaviour.
 *
 * `ApiError.message` is already the server's own `{ error }` text, so the
 * refusal a user reads is the refusal the API actually gave — not a generic
 * "something went wrong" invented on the client.
 *
 * 401 is deliberately excluded: `apiFetch` already routes session expiry to the
 * login redirect, and a toast on top of a redirect is noise.
 */
const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // Rate limiting (2026-10-05): a 429 is not retried — the retry would be
      // refused by the same window and spend the budget it is waiting on.
      // 🔴 19B exit (walk defects 1, 2): nor is any other 4xx — a refusal is the
      // server's answer, and three retries were ~7 s of "Loading…" before a
      // refused screen said anything. A network failure or a 5xx keeps three.
      retry: retryRead,
    },
  },
  // A page whose READS were refused gets one sentence saying why and for how
  // long — otherwise it would render empty with no explanation at all.
  queryCache: new QueryCache({
    onError: (error) => {
      const wait = rateLimitedSecondsOf(error);
      if (wait !== null) notifyRateLimited(wait);
    },
  }),
  mutationCache: new MutationCache({
    onError: (error, _vars, _ctx, mutation) => {
      if (mutation.options.onError) return; // the form handles it itself
      const status = error instanceof ApiError ? error.status : 0;
      if (status === 401) return;
      // The rate limit, from either client — titled as what it is, not as a
      // save that failed for some reason of its own.
      const wait = rateLimitedSecondsOf(error);
      if (wait !== null) {
        notifyRateLimited(wait);
        return;
      }
      // Phase 13A: only a supplier's ADVANCE tax invoice is refused for its
      // evidence (it only claims VAT) — it stays a draft; say that, keyed on
      // the structured code (the Approvals page lands here).
      if (error instanceof ApiError && (error.code === "input_vat_evidence_insufficient" || error.code === "input_vat_not_deductible")) {
        toast({ title: tOutside("Not posted — the evidence does not support the claim", "لم يُرحّل — الإثبات لا يدعم الخصم"), description: error.message });
        return;
      }
      // Phase 13B S1: a note against an opening payable (or its declaration) — the title says the next step,
      // keyed on the code from either client; the server's WHOLE sentence beneath.
      const s1 = refusalOf(error);
      // DR-45 (I): a WHT correction that would rewrite a payment's recorded cash — the same shape, its own titles
      const s1Title = openingVatRefusalTitle(s1.code, tOutside) ?? whtCorrectionRefusalTitle(s1.code, tOutside);
      if (s1Title) {
        toast({ variant: "destructive", title: s1Title, description: s1.words });
        return;
      }
      toast({
        variant: "destructive",
        title:
          status === 423 ? tOutside("This period is closed", "هذه الفترة مقفلة")
          : status === 409 ? tOutside("That conflicts with the current state", "هذا يتعارض مع الحالة الحالية")
          : status >= 500 ? tOutside("The server could not complete that", "تعذر على الخادم إتمام العملية")
          : tOutside("That could not be saved", "تعذر الحفظ"),
        // 🔴 A25: the refusal's own sentence in the reader's language (refusalOf), not the raw English message.
        description: error instanceof Error ? refusalOf(error).words : tOutside("Please try again.", "يرجى المحاولة مرة أخرى."),
      });
    },
  }),
});

function AuthGuard({ children }: { children: React.ReactNode }) {
  const { user, loading } = useAuth();
  const [location, navigate] = useLocation();
  // 🔴 N-3 (carry-over Batch 1, 2026-11-07): a user whose company is not yet approved goes to the review screen at
  // sign-in and on every load, and the hub is never rendered on the way: the gate below returns before any Layout.
  const toReview = awaitingReview(user) && location !== "/verification";

  // Redirect to login in an effect to avoid setState-during-render
  useEffect(() => {
    if (!loading && !user) {
      navigate('/login');
    } else if (!loading && toReview) {
      navigate('/verification', { replace: true });
    }
  }, [loading, user, toReview, navigate]);

  if (loading) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-muted-foreground text-sm">{tOutside("Loading…", "جارٍ التحميل…")}</div>
      </div>
    );
  }

  if (!user) return null;

  // 🔴 Phase 19A (19.1/19.2): the second factor comes before everything — the code, or enrolment where the role
  // requires one. Shown on its own: until the step is done the server refuses every other request.
  if (user.mfaStep) {
    return (
      <div className="min-h-screen bg-background flex items-start justify-center p-6">
        <SecondFactor step={user.mfaStep} />
      </div>
    );
  }

  // H-15 (DR-06, DR-27): a password someone else set is changed before anything else. Shown on its own — inside
  // Layout the sidebar's queries would all be refused while the change is owed.
  if (user.passwordChangeRequired) {
    return (
      <div className="min-h-screen bg-background flex items-start justify-center p-6" data-testid="password-change-required">
        <ChangePassword />
      </div>
    );
  }

  // N-3: on the way to the review screen nothing of the hub is rendered, not even for one frame.
  if (toReview) {
    return (
      <div className="min-h-screen bg-background flex items-center justify-center">
        <div className="text-muted-foreground text-sm">{tOutside("Loading…", "جارٍ التحميل…")}</div>
      </div>
    );
  }

  return <>{children}</>;
}

/**
 * 🔴 A new page opens at its top (Phase 18 final round; register §11.151): the document keeps its scroll offset across a
 * client-side navigation, so a link followed from far down a list opened the next page past what it was opened to show.
 * Going back is not a new page: the browser restores that position itself.
 */
function NewPageAtTop() {
  const [location] = useLocation();
  const first = useRef(true);
  const wentBack = useRef(false);
  useEffect(() => {
    const onPop = () => { wentBack.current = true; };
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);
  useEffect(() => {
    if (first.current) { first.current = false; return; }
    if (wentBack.current) { wentBack.current = false; return; }
    window.scrollTo(0, 0);
  }, [location]);
  return null;
}

function Router() {
  return (
    <>
    <NewPageAtTop />
    <Switch>
      {/* Public */}
      <Route path="/login" component={Login} />
      <Route path="/signup" component={Signup} />
      {/* Public + token-authenticated: the invitee may have no account yet. */}
      <Route path="/accept-invite" component={AcceptInvite} />

      {/*
        Authenticated but OUTSIDE Layout: these serve users who cannot reach
        business routes at all — an org pending verification (M11.2 gate) and a
        platform operator (no org membership). Rendering them inside Layout would
        fire the sidebar's tenant-scoped queries, which 403 for both.
      */}
      <Route path="/verification">
        <AuthGuard><VerificationStatus /></AuthGuard>
      </Route>
      <Route path="/operator">
        <AuthGuard><OperatorReview /></AuthGuard>
      </Route>

      {/* Protected — everything else */}
      <Route>
        <AuthGuard>
          <Layout>
            {/* M22 (D3): the one closed-month explanation, for every page. */}
            <PeriodClosedDialog />
            <Switch>
              <Route path="/" component={Dashboard} />
              <Route path="/transactions" component={Transactions} />
              <Route path="/review" component={TransactionReview} />
              <Route path="/recurring" component={Recurring} />
              <Route path="/findings" component={Findings} />
              <Route path="/categorize" component={Categorize} />
              <Route path="/upload" component={Upload} />
              {/* Sales */}
              <Route path="/customers" component={Customers} />
              <Route path="/customers/:id" component={CustomerDetail} />
              <Route path="/customers/:id/statement" component={CustomerStatement} />
              <Route path="/payments" component={Payments} />
              <Route path="/quotations" component={Quotations} />
              <Route path="/invoices" component={Invoices} />
              <Route path="/invoices/:id" component={InvoiceDetail} />
              <Route path="/credit-notes" component={CreditNotes} />
              {/* Scanner review */}
              <Route path="/scan-review" component={ScanReview} />
              {/* Purchases */}
              <Route path="/vendors" component={Vendors} />
              <Route path="/vendors/:id" component={VendorDetail} />
              <Route path="/purchase-orders" component={PurchaseOrders} />
              <Route path="/bills" component={Bills} />
              {/* Phase 13: expenses (bills paid when recorded) and the documents held for VAT evidence */}
              <Route path="/expenses" component={Expenses} />
              <Route path="/vat-evidence" component={VatEvidence} />
              {/* Report pages (each backed by a mounted API route) */}
              <Route path="/ar-aging" component={ArAging} />
              <Route path="/invoice-summary" component={InvoiceSummary} />
              <Route path="/ap-aging" component={ApAging} />
              <Route path="/payroll-report" component={PayrollReport} />
              <Route path="/asset-schedule" component={AssetSchedule} />
              {/* Reports Hub */}
              <Route path="/reports" component={ReportsHub} />
              <Route path="/finance-hub" component={FinanceHub} />
              <Route path="/analytics" component={Analytics} />
              {/* New report pages under /reports/* */}
              <Route path="/reports/journal-report" component={JournalReport} />
              <Route path="/reports/journal-lines" component={JournalLinesDataset} />
              <Route path="/reports/builder" component={ReportBuilder} />
              <Route path="/reports/saved" component={SavedReports} />
              <Route path="/reports/deliveries" component={ReportDeliveries} />
              <Route path="/reports/sales-documents" component={SalesDocumentsDataset} />
              <Route path="/reports/purchase-documents" component={PurchaseDocumentsDataset} />
              <Route path="/reports/cash-movements" component={CashMovementsDataset} />
              <Route path="/reports/vat-lines" component={VatLinesDataset} />
              <Route path="/reports/account-statement" component={AccountStatement} />
              <Route path="/reports/account-summary" component={AccountSummary} />
              <Route path="/reports/general-ledger" component={GeneralLedger} />
              <Route path="/reports/customer-ledger" component={CustomerLedger} />
              <Route path="/reports/owner-equity" component={OwnerEquity} />
              <Route path="/reports/tax-journal-entries" component={TaxJournalEntries} />
              <Route path="/reports/activity" component={ActivityReport} />
              <Route path="/reports/aging" component={AgingReports} />
              {/* General Ledger */}
              {/* 🔴 A15 review (0164): before /journal-entries */}
              <Route path="/journal-entries/unclassified" component={UnclassifiedEntries} />
              <Route path="/journal-entries" component={JournalEntries} />
              <Route path="/trial-balance" component={TrialBalance} />
              {/* Financial Reports */}
              <Route path="/income-statement" component={IncomeStatement} />
              <Route path="/balance-sheet" component={BalanceSheet} />
              <Route path="/cash-flow" component={CashFlow} />
              <Route path="/vat" component={VatReport} />
              <Route path="/zakat" component={ZakatReport} />
              {/* Phase 16 — Saudi tax */}
              <Route path="/zakat/classification" component={ZakatClassification} />
              <Route path="/tax/income-tax" component={IncomeTax} />
              <Route path="/tax/computations/:id" component={TaxComputationDetail} />
              <Route path="/tax/withholding" component={WithholdingTax} />
              <Route path="/tax/obligations" component={TaxObligations} />
              {/* HR & Payroll */}
              <Route path="/employees" component={Employees} />
              <Route path="/payroll" component={Payroll} />
              {/* Assets & Inventory */}
              <Route path="/assets/income-tax-pool" component={IncomeTaxPool} />
              <Route path="/assets/vat-adjustments" component={VatCapitalAssets} />
              <Route path="/assets/report" component={FixedAssetReport} />
              <Route path="/recognition-schedules" component={RecognitionSchedules} />
              <Route path="/supplier-payments" component={SupplierPayments} />
              <Route path="/supplier-credit-notes" component={SupplierCreditNotes} />
              {/* B5: one component, two routes — the list and one supplier’s statement. */}
              <Route path="/supplier-statements" component={SupplierStatements} />
              <Route path="/supplier-statements/:vendorId" component={SupplierStatements} />
              <Route path="/assets/:id" component={AssetDetail} />
              <Route path="/assets" component={Assets} />
              <Route path="/products" component={Products} />
              {/* Banking */}
              <Route path="/bank-accounts" component={BankAccounts} />
              <Route path="/bank-matching" component={BankMatching} />
              <Route path="/bank-statements" component={BankStatements} />
              <Route path="/bank-reconciliation" component={BankReconciliation} />
              <Route path="/bank-reconciliations" component={BankReconciliations} />
              <Route path="/bank-transfers" component={BankTransfers} />
              <Route path="/cash-position" component={CashPosition} />
              {/* Phase 17 — Treasury */}
              <Route path="/treasury" component={Treasury} />
              {/* Planning */}
              <Route path="/budgets" component={Budgets} />
              <Route path="/budgets/:id" component={BudgetDetail} />
              {/* Settings */}
              <Route path="/categories" component={Categories} />
              <Route path="/approvals" component={Approvals} />
              <Route path="/company" component={CompanySettings} />
              <Route path="/migration" component={Migration} />
              <Route path="/migration/:id" component={MigrationWorkspace} />
              <Route path="/closed-months" component={ClosedMonths} />
              <Route path="/audit-trail" component={AuditTrail} />
              <Route path="/zatca" component={ZatcaOnboarding} />
              <Route path="/users" component={UserManagement} />
              <Route path="/change-password" component={ChangePassword} />
              <Route path="/security/sessions" component={SecuritySessions} />
              <Route path="/security/two-step" component={SecurityTwoStep} />
              <Route path="/security/settings" component={SecuritySettings} />
              {/*
                Every COMING SOON entry in the navigation resolves here, by
                slug. One route rather than forty, for the reason given in
                `lib/comingSoon.ts`: the placeholder convention only holds if
                the blocker is a required FIELD rather than an instruction.
              */}
              <Route path="/integrations" component={Integrations} />
              <Route path="/coming-soon/:slug" component={ComingSoon} />
              <Route component={NotFound} />
            </Switch>
          </Layout>
        </AuthGuard>
      </Route>
    </Switch>
    </>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, '')}>
          <LanguageProvider>
            {/*
              OUTSIDE AuthProvider and above the Router, so the banner renders
              on the login page too (D7 — "every page including login"). Placing
              it inside Layout would have covered only authenticated pages,
              which is exactly where a demo notice is least needed: the person
              deciding whether to trust these numbers sees the login screen
              first.
            */}
            <DemoBanner />
            <AuthProvider>
              <Router />
            </AuthProvider>
            {/* 🔴 19B exit (walk defect 6): inside the language provider, so the toast area is named in the reader's language */}
            <Toaster />
          </LanguageProvider>
        </WouterRouter>
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
