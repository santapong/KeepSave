import { useState, useRef, useEffect } from 'react';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { MessageCircle, Send } from '@/components/icons';
import { Dialog, DialogContent, DialogDescription, DialogTitle, DialogTrigger } from '@/components/ui/dialog';
import type { DashboardApplication } from '../types';

interface Message {
  role: 'user' | 'assistant';
  content: string;
}

interface AppChatbotProps {
  applications: DashboardApplication[];
}

export function AppChatbot({ applications }: AppChatbotProps) {
  const [isOpen, setIsOpen] = useState(false);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState('');
  const messagesEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    messagesEndRef.current?.scrollIntoView?.({ block: 'nearest' });
  }, [messages]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!input.trim()) return;

    const userMessage = input.trim();
    setInput('');
    const response = generateResponse(userMessage, applications);
    setMessages(prev => [...prev, { role: 'user', content: userMessage }, { role: 'assistant', content: response }]);
  };

  return (
    <Dialog open={isOpen} onOpenChange={open => {
      setIsOpen(open);
      if (!open) { setInput(''); setMessages([]); }
    }}>
      <DialogTrigger asChild>
        <Button variant="outline" className="gap-2 sm:ml-auto">
          <MessageCircle size={16} /> App Assistant
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-lg max-h-[88dvh] overflow-y-auto">
        <DialogTitle>App Assistant</DialogTitle>
        <DialogDescription>Search the {applications.length} visible {applications.length === 1 ? 'service' : 'services'} locally. No messages leave this browser.</DialogDescription>
          <div role="log" aria-label="Directory conversation" className="flex-1 overflow-y-auto p-3 flex flex-col gap-2 min-h-[200px] max-h-[320px]">
            {messages.length === 0 && (
              <div className="text-center py-10 px-4 text-muted-foreground text-sm">
                <p>Search by name, category or favorite.</p>
                <p className="mt-2 text-xs">Try &quot;List apps&quot; or &quot;Show favorites&quot;.</p>
              </div>
            )}
            {messages.map((msg, i) => (
              <div
                key={i}
                className={cn(
                  'px-3 py-2 rounded-xl max-w-[85%] text-sm leading-relaxed whitespace-pre-wrap',
                  msg.role === 'user'
                    ? 'self-end bg-primary text-primary-foreground'
                    : 'self-start bg-muted text-foreground'
                )}
              >
                {msg.content}
              </div>
            ))}
            <div ref={messagesEndRef} />
          </div>

          <form onSubmit={handleSubmit} className="p-3 border-t border-border flex gap-2">
            <Input
              value={input}
              onChange={(e) => setInput(e.target.value)}
              aria-label="Search saved applications" placeholder="Ask about your apps…"
              className="flex-1 text-sm"
            />
            <Button type="submit" size="sm" aria-label="Ask" disabled={!input.trim()}>
              <Send className="h-4 w-4" />
            </Button>
          </form>
      </DialogContent>
    </Dialog>
  );
}

function generateResponse(query: string, apps: DashboardApplication[]): string {
  const q = query.toLowerCase();

  if (q.includes('what app') || q.includes('list') || q.includes('all app') || q.includes('show me')) {
    if (apps.length === 0) return 'You don\'t have any applications registered yet. Click "+ Register Service" to add one!';
    const list = apps.map((a) => `\u2022 ${a.icon} ${a.name} - ${a.category}`).join('\n');
    return `Visible applications (${apps.length})\n\n${list}`;
  }

  const categories = [...new Set(apps.map((a) => a.category))];
  for (const cat of categories) {
    if (q.includes(cat.toLowerCase())) {
      const matched = apps.filter((a) => a.category === cat);
      if (matched.length === 0) return `No applications found in the "${cat}" category.`;
      const list = matched.map((a) => `\u2022 ${a.icon} ${a.name} - ${a.description || 'No description'}`).join('\n');
      return `Found ${matched.length} app(s) in "${cat}":\n\n${list}`;
    }
  }

  const matched = apps.filter(
    (a) => a.name.toLowerCase().includes(q) || (a.description || '').toLowerCase().includes(q)
  );
  if (matched.length > 0) {
    const list = matched.map((a) => `\u2022 ${a.icon} ${a.name} (${a.category})\n  ${a.description || 'No description'}`).join('\n\n');
    return `Found ${matched.length} matching app(s):\n\n${list}`;
  }

  if (q.includes('favorite') || q.includes('fav')) {
    const favs = apps.filter((a) => a.is_favorite);
    if (favs.length === 0) return 'You haven\'t favorited any applications yet. Click the star icon on any app card to favorite it.';
    const list = favs.map((a) => `\u2022 ${a.icon} ${a.name} - ${a.category}`).join('\n');
    return `Your favorite apps:\n\n${list}`;
  }

  if (q.includes('stat') || q.includes('how many') || q.includes('count')) {
    const catCounts = categories.map((c) => `${c}: ${apps.filter((a) => a.category === c).length}`).join(', ');
    return `Visible applications (${apps.length})\nBy category · ${catCounts || 'none'}`;
  }

  if (q.includes('help') || q.includes('what can')) {
    return 'I can help you with:\n\n\u2022 "List all apps" - see the visible applications\n\u2022 "Find dev tools" - search by category\n\u2022 "Search MedQCNN" - find apps by name\n\u2022 "Show favorites" - see your favorites\n\u2022 "Stats" - count the visible applications';
  }

  return `I couldn't find apps matching "${query}". Try asking "list all apps" or "help" to see what I can do.`;
}
