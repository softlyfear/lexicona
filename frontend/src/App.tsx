import { BrowserRouter, Navigate, Route, Routes } from 'react-router'
import { AiTranslationAccess } from './aiTranslationAccess'
import { errorMessage, getApiSessionGeneration } from './api'
import { ConfirmDialogHost } from './components/ConfirmDialog'
import { Layout } from './components/Layout'
import ui from './components/ui.module.css'
import { AccountPage } from './pages/AccountPage'
import { AdminRoute } from './pages/AdminRoute'
import { AdminTagsPage } from './pages/AdminTagsPage'
import { AdminTrainingPage } from './pages/AdminTrainingPage'
import { AdminUsersPage } from './pages/AdminUsersPage'
import { AdminWordsPage } from './pages/AdminWordsPage'
import { useAdminConnection } from './pages/adminAccess'
import { LoginPage } from './pages/LoginPage'
import { OfflinePage } from './pages/OfflinePage'
import { SettingsPage } from './pages/SettingsPage'
import { SoundsPage } from './pages/SoundsPage'
import { StatisticsPage } from './pages/StatisticsPage'
import { TrainingPage } from './pages/TrainingPage'
import { WordsPage } from './pages/WordsPage'
import {
  getSessionRevision,
  queryClient,
  requiresExplicitLogin,
  updateSessionAiAccess,
  useSession,
} from './session'
import { useOfflinePractice } from './useOfflinePractice'

export function App() {
  return (
    <>
      <AppContent />
      <ConfirmDialogHost />
    </>
  )
}

function AppContent() {
  const session = useSession()
  const offline = useOfflinePractice(session)
  const online = useAdminConnection()

  const offlinePage = offline.offline && !requiresExplicitLogin() && session.data !== null && (
    <OfflinePage
      key="offline"
      record={offline.readyPack}
      loading={offline.loadingPack}
      message={offline.message}
      onSave={offline.save}
      onLogout={offline.signOut}
      ownsSpeech={!session.data}
    />
  )
  const adminUnavailable = !online || Boolean(offlinePage) || offline.connectionLost
  // Keep the keyed exercise mounted when a cold start recovers its session
  // but replay is still offline.
  if (!session.data && offlinePage)
    return (
      <AiTranslationAccess.Provider value={{ enabled: false }}>
        {offlinePage}
      </AiTranslationAccess.Provider>
    )
  if (session.isPending)
    return (
      <main style={{ padding: '1rem' }}>
        <p role="status">Открываем Lexicona…</p>
      </main>
    )
  if (session.isError && !session.data && !offlinePage)
    return (
      <div style={{ padding: '1rem' }}>
        <p className={ui.error} role="alert">
          {errorMessage(session.error)}
        </p>
        <button className={ui.button} onClick={() => void session.refetch()}>
          Повторить
        </button>
      </div>
    )
  if (!session.data) return <LoginPage />

  const { user } = session.data
  const revision = getSessionRevision()
  const generation = getApiSessionGeneration()

  function onAiDenied() {
    if (generation !== getApiSessionGeneration()) return
    // Discard any session read started before the authoritative denial.
    updateSessionAiAccess(revision, user.id, false)
    if (navigator.onLine) void queryClient.invalidateQueries({ queryKey: ['session'], exact: true })
  }

  return (
    <AiTranslationAccess.Provider
      value={{ enabled: user.ai_translation_enabled === true, onDenied: onAiDenied }}
    >
      <div hidden={Boolean(offlinePage)}>
        {/* A different account gets a fresh tree with no leftover component state. */}
        <BrowserRouter key={user.id}>
          <Routes>
            <Route
              element={
                <Layout user={user} onLogout={offline.signOut} adminAvailable={!adminUnavailable} />
              }
            >
              <Route
                index
                element={
                  <WordsPage
                    userId={user.id}
                    paused={Boolean(offlinePage)}
                    reviewModeEnabled={user.preferences?.word_review_mode === true}
                  />
                }
              />
              <Route
                path="training"
                element={
                  <TrainingPage
                    key={getSessionRevision()}
                    userId={user.id}
                    accountTraining={user.preferences?.training}
                    autoAdvance={user.preferences?.training_auto_advance === true}
                    autoCheck={user.preferences?.training_auto_check === true}
                    autoCheckSeconds={user.preferences?.training_auto_check_seconds}
                    paused={Boolean(offlinePage)}
                  />
                }
              />
              <Route path="statistics" element={<StatisticsPage />} />
              <Route path="sounds" element={<SoundsPage />} />
              <Route path="account" element={<AccountPage user={user} />} />
              {user.is_admin && (
                <Route
                  path="admin"
                  element={
                    <AdminRoute
                      key={`${getSessionRevision()}:${getApiSessionGeneration()}`}
                      userId={user.id}
                      revision={getSessionRevision()}
                      sessionGeneration={getApiSessionGeneration()}
                      suspended={adminUnavailable}
                    />
                  }
                >
                  <Route path="users" element={<AdminUsersPage />} />
                  <Route path="words" element={<AdminWordsPage />} />
                  <Route path="tags" element={<AdminTagsPage />} />
                  <Route path="training" element={<AdminTrainingPage />} />
                </Route>
              )}
              <Route
                path="settings"
                element={<SettingsPage user={user} offline={offline.settings} />}
              />
              <Route path="*" element={<Navigate to="/" replace />} />
            </Route>
          </Routes>
        </BrowserRouter>
      </div>
      {offlinePage}
    </AiTranslationAccess.Provider>
  )
}
