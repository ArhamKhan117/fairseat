import { lazy, Suspense } from 'react';
import { BrowserRouter, Link, Route, Routes } from 'react-router-dom';
import { LandingPage } from './landing/Landing';

// The dashboard (and with it the wallet libraries and the Concordium SDK) loads only when a dashboard page is opened,
// so the landing page stays light.
const AppShell = lazy(() => import('./app/AppShell').then((m) => ({ default: m.AppShell })));
const OverviewPage = lazy(() => import('./app/Overview').then((m) => ({ default: m.OverviewPage })));
const DropsPage = lazy(() => import('./app/Drops').then((m) => ({ default: m.DropsPage })));
const DoorIndexPage = lazy(() => import('./app/Drops').then((m) => ({ default: m.DoorIndexPage })));
const AgentsPage = lazy(() => import('./app/Agents').then((m) => ({ default: m.AgentsPage })));
const DropPage = lazy(() => import('./pages/Drop').then((m) => ({ default: m.DropPage })));
const DoorPage = lazy(() => import('./pages/Door').then((m) => ({ default: m.DoorPage })));
const EnrolPage = lazy(() => import('./pages/Enrol').then((m) => ({ default: m.EnrolPage })));
const SetupPage = lazy(() => import('./pages/Setup').then((m) => ({ default: m.SetupPage })));
const FanPage = lazy(() => import('./pages/Fan').then((m) => ({ default: m.FanPage })));
const OrganiserPage = lazy(() => import('./pages/Organiser').then((m) => ({ default: m.OrganiserPage })));
const ReconcilePage = lazy(() => import('./pages/Reconcile').then((m) => ({ default: m.ReconcilePage })));
// Full-screen phone pages, outside the dashboard: they load without the wallet libraries or the Concordium SDK.
const TicketPage = lazy(() => import('./pages/Ticket').then((m) => ({ default: m.TicketPage })));
const ScanPage = lazy(() => import('./pages/Scan').then((m) => ({ default: m.ScanPage })));
const StatusPage = lazy(() => import('./pages/Status').then((m) => ({ default: m.StatusPage })));

function Blank() {
    return <div style={{ minHeight: '100vh', background: 'var(--canvas)' }} />;
}

function NotFound() {
    return (
        <div className="wrap narrow">
            <div className="card">
                <div className="empty">
                    <h3>This page does not exist</h3>
                    <p className="muted">
                        Check the link, or go to <Link to="/dashboard">the dashboard</Link> or <Link to="/">the home page</Link>.
                    </p>
                </div>
            </div>
        </div>
    );
}


export function App() {
    return (
        <BrowserRouter>
            <Routes>
                <Route index element={<LandingPage />} />
                <Route path="ticket" element={<Suspense fallback={<Blank />}><TicketPage /></Suspense>} />
                <Route path="scan" element={<Suspense fallback={<Blank />}><ScanPage /></Suspense>} />
                <Route
                    element={
                        <Suspense fallback={<Blank />}>
                            <AppShell />
                        </Suspense>
                    }
                >
                    <Route path="dashboard" element={<OverviewPage />} />
                    <Route path="drops" element={<DropsPage />} />
                    <Route path="drops/:id" element={<DropPage />} />
                    <Route path="fan" element={<FanPage />} />
                    <Route path="agents" element={<AgentsPage />} />
                    <Route path="enrol/:id" element={<EnrolPage />} />
                    <Route path="setup/:id" element={<SetupPage />} />
                    <Route path="organiser" element={<OrganiserPage />} />
                    <Route path="door" element={<DoorIndexPage />} />
                    <Route path="door/:dropId" element={<DoorPage />} />
                    <Route path="reconcile" element={<ReconcilePage />} />
                    <Route path="reconcile/:dropId" element={<ReconcilePage />} />
                    <Route path="status" element={<StatusPage />} />
                    <Route path="*" element={<NotFound />} />
                </Route>
            </Routes>
        </BrowserRouter>
    );
}
