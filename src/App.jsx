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

export default function App() {
  const [view, setView] = useState('landing');
  const [entryMode, setEntryMode] = useState('staff');
  return (
    <LanguageProvider>
      <StoreProvider>
        {view === 'landing'
          ? <Landing goDemo={(mode) => {
              setEntryMode(typeof mode === 'string' ? mode : 'staff');
              setView('demo');
              window.scrollTo(0,0);
            }}/>
          : <EntryGate initialMode={entryMode} goHome={() => { setView('landing'); window.scrollTo(0,0); }}/>}
        <ChatbotWidget />
      </StoreProvider>
    </LanguageProvider>
  );
}
