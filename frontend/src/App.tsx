import { Navigate, Outlet, Route, Routes } from 'react-router-dom';
import { RequireAuth } from './components/auth/RequireAuth';
import { LoginPage } from './pages/LoginPage';
import { OverviewPage } from './pages/OverviewPage';
import { RunsListPage } from './pages/RunsListPage';
import { NewRunPage } from './pages/NewRunPage';
import { RunDetailPage } from './pages/RunDetailPage';
import { ReportsListPage } from './pages/ReportsListPage';
import { ClientsPage } from './pages/ClientsPage';
import { RunSlotsPage } from './pages/RunSlotsPage';
import { PortfolioPage } from './pages/PortfolioPage';
import { ClientViewPage } from './pages/ClientViewPage';
import { CompareReportsPage } from './pages/CompareReportsPage';
import { SettingsPage } from './pages/SettingsPage';
import { OnboardingPage } from './pages/OnboardingPage';
import { DomainIntelligencePage } from './pages/DomainIntelligencePage';
import { AnalyticsPreviewPage } from './pages/report-wizard/AnalyticsPreviewPage';
import { ReportPreviewWizardPage } from './pages/report-wizard/ReportPreviewWizardPage';
import { EmailDraftPage } from './pages/report-wizard/EmailDraftPage';
import { SendConfirmationPage } from './pages/report-wizard/SendConfirmationPage';

export default function App() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />

      {/* Everything else requires login -- a single layout route gates the
          whole existing route tree via <Outlet/>, so none of the existing
          page routes below had to change. */}
      <Route
        element={
          <RequireAuth>
            <Outlet />
          </RequireAuth>
        }
      >
        <Route path="/" element={<Navigate to="/overview" replace />} />
        <Route path="/overview" element={<OverviewPage />} />
        <Route path="/runs" element={<RunsListPage />} />
        <Route path="/runs/new" element={<NewRunPage />} />
        <Route path="/runs/:runId" element={<RunDetailPage />} />
        <Route path="/run-slots" element={<RunSlotsPage />} />
        <Route path="/reports" element={<ReportsListPage />} />
        <Route path="/clients" element={<ClientsPage />} />
        <Route path="/clients/:clientId" element={<ClientViewPage />} />
        <Route path="/portfolio" element={<PortfolioPage />} />
        <Route path="/compare" element={<CompareReportsPage />} />
        <Route path="/domain-intelligence" element={<DomainIntelligencePage />} />
        <Route path="/settings" element={<SettingsPage />} />
        <Route path="/onboarding" element={<OnboardingPage />} />
        <Route path="/reports/:reportId/analytics" element={<AnalyticsPreviewPage />} />
        <Route path="/reports/:reportId/preview" element={<ReportPreviewWizardPage />} />
        <Route path="/reports/:reportId/email" element={<EmailDraftPage />} />
        <Route path="/reports/:reportId/send" element={<SendConfirmationPage />} />
        {/* A mistyped address showed a blank page (audit 2026-10-27) -- back to the Overview instead. */}
        <Route path="*" element={<Navigate to="/overview" replace />} />
      </Route>
    </Routes>
  );
}
