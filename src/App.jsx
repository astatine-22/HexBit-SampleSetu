import React, { useState } from 'react';
import { StoreProvider, useStore } from './lib/store.jsx';
import { LanguageProvider } from './lib/i18n.jsx';
import Landing from './components/Landing.jsx';
import Dashboard from './components/Dashboard.jsx';
import AuthScreen from './components/AuthScreen.jsx';
import ChatbotWidget from './components/ChatbotWidget.jsx';

function EntryGate({ goHome, initialMode }) {
  const { auth } = useStore();
  return auth ? <Dashboard goHome={goHome}/> : <AuthScreen goHome={goHome} initialMode={initialMode}/>;
}

function AppShell() {
  const { auth } = useStore();
  // Signed-in users land straight back on the Dashboard after a refresh.
  const [view, setView] = useState(() => (auth ? 'app' : 'landing'));
  const [entryMode, setEntryMode] = useState('staff');
  const goHome = () => { setView('landing'); window.scrollTo(0, 0); };

  return view === 'landing'
    ? <Landing goDemo={(mode) => {
        setEntryMode(typeof mode === 'string' ? mode : 'staff');
        setView('demo');
        window.scrollTo(0, 0);
      }}/>
    : <EntryGate initialMode={entryMode} goHome={goHome}/>;
}

export default function App() {
  return (
    <LanguageProvider>
      <StoreProvider>
        <AppShell />
        <ChatbotWidget />
      </StoreProvider>
    </LanguageProvider>
  );
}
