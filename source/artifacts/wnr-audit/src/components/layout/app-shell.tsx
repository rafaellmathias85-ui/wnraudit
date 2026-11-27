import { useState } from "react";
import { Link, useLocation } from "wouter";
import { LayoutDashboard, LogOut, Menu, X, Activity, Server, Globe, SquareTerminal, Mail, GraduationCap, Cpu, ShieldAlert, ListChecks, ShieldCheck, FolderOpen, HardDrive, Crown, ArrowLeft } from "lucide-react";
import winnerLogo from "@/assets/winner-logo-escuro.png";
import { cn } from "@/lib/utils";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";

export interface CurrentUser {
  email: string;
  fullName?: string | null;
}

interface AppShellProps {
  children: React.ReactNode;
  isSuperAdmin?: boolean;
  me?: CurrentUser;
}

// Não existe "logout" de verdade sem Clerk: quem controla a identidade é o
// Helpdesk. Isso só limpa a sessão interna do Audit e volta pro Helpdesk.
function handleSignOut() {
  window.location.href = "/api/sso/logout";
}

// Menu agrupado em seções, como o menu lateral do Helpdesk
const navSections = [
  {
    label: "Visão geral",
    items: [
      { name: "Dashboard", href: "/dashboard", icon: LayoutDashboard },
      { name: "Security Center", href: "/security-center", icon: Activity },
    ],
  },
  {
    label: "Microsoft 365",
    items: [
      { name: "Tenants Microsoft", href: "/tenants", icon: Server },
      { name: "Postura & Políticas", href: "/posture", icon: ShieldCheck },
      { name: "Administradores Entra", href: "/entra-admins", icon: Crown },
      { name: "Alertas", href: "/alerts", icon: ShieldAlert },
      { name: "Políticas de Alerta", href: "/alerts/policies", icon: ListChecks },
      { name: "Gerenciar Bibliotecas", href: "/libraries", icon: FolderOpen },
      { name: "Armazenamento", href: "/storage", icon: HardDrive },
      { name: "Admin Console", href: "/admin-console", icon: SquareTerminal },
    ],
  },
  {
    label: "Infraestrutura",
    items: [
      { name: "Security Probes", href: "/probes", icon: Cpu },
      { name: "Superfície Externa", href: "/external", icon: Globe },
    ],
  },
  {
    label: "Pessoas",
    items: [
      { name: "Simulação Phishing", href: "/phishing", icon: Mail },
      { name: "Conscientização", href: "/awareness", icon: GraduationCap },
    ],
  },
  // "Usuários" removido do menu: quem acessa o Audit é decidido inteiramente
  // pelo Helpdesk (ADMIN/SUPPORT via SSO), não por essa tela.
];

const allItems = navSections.flatMap((s) => s.items);

// Item ativo: o href mais específico que casa com a rota ("/alerts/policies" vence "/alerts")
function activeHref(location: string) {
  return allItems
    .filter((i) => location === i.href || location.startsWith(`${i.href}/`))
    .sort((a, b) => b.href.length - a.href.length)[0]?.href;
}

function iniciais(nome: string) {
  const partes = nome.replace(/@.*/, "").split(/[\s._-]+/).filter(Boolean);
  return ((partes[0]?.[0] ?? "U") + (partes.length > 1 ? partes[partes.length - 1][0] : "")).toUpperCase();
}

export function AppShell({ children, isSuperAdmin = false, me }: AppShellProps) {
  const [location] = useLocation();
  const [isMobileMenuOpen, setIsMobileMenuOpen] = useState(false);

  const displayName = me?.fullName || me?.email || "Usuário";
  const initials = iniciais(me?.fullName || me?.email || "U");
  const ativo = activeHref(location);
  const pagina = allItems.find((i) => i.href === ativo);
  const secao = navSections.find((s) => s.items.some((i) => i.href === ativo));

  const nav = (
    <nav className="flex-1 overflow-y-auto overflow-x-hidden flex flex-col gap-0.5 px-2 py-1.5">
      {navSections.map((section, idx) => (
        <div key={section.label} className="flex flex-col gap-0.5">
          {idx > 0 && <div className="h-px bg-border mx-1 my-2" />}
          <div className="w-eyebrow px-3 pt-3.5 pb-1.5">{section.label}</div>
          {section.items.map((item) => (
            <Link
              key={item.href}
              href={item.href}
              data-active={item.href === ativo}
              aria-current={item.href === ativo ? "page" : undefined}
              className="w-nav-item flex items-center gap-3 rounded-[10px] px-3 py-2 text-sm font-medium"
              onClick={() => setIsMobileMenuOpen(false)}
            >
              <item.icon className="h-[18px] w-[18px] shrink-0" />
              <span className="truncate">{item.name}</span>
            </Link>
          ))}
        </div>
      ))}
    </nav>
  );

  const rodape = (
    <div className="border-t px-3.5 py-3">
      <div className="flex items-center gap-3">
        <span className="w-avatar h-[34px] w-[34px] shrink-0 rounded-full flex items-center justify-center text-[13px]" aria-hidden="true">
          {initials}
        </span>
        <div className="min-w-0">
          <p className="text-[13px] font-semibold truncate">{displayName}</p>
          {me?.fullName && <p className="text-xs text-muted-foreground truncate">{me.email}</p>}
        </div>
      </div>
      <button
        type="button"
        onClick={handleSignOut}
        className="w-nav-item mt-2 flex w-full items-center gap-2 rounded-[10px] px-3 py-1.5 text-[13px]"
      >
        <LogOut className="h-[18px] w-[18px] shrink-0" />
        Voltar ao Helpdesk
      </button>
    </div>
  );

  const logo = (
    <Link href="/dashboard" className="flex items-center gap-2.5" aria-label="WNR Audit — início">
      <img src={winnerLogo} className="h-[30px] w-auto" alt="Winner Tecnologia" />
      <span className="font-display text-[13px] font-extrabold tracking-tight text-muted-foreground border-l pl-2.5">Audit</span>
    </Link>
  );

  return (
    <div className="min-h-screen bg-background flex flex-col md:flex-row">
      {/* Menu lateral (desktop) */}
      <aside className="hidden md:flex w-[248px] shrink-0 flex-col border-r bg-sidebar h-screen sticky top-0">
        <div className="flex items-center min-h-16 px-3.5 border-b">{logo}</div>
        {nav}
        {rodape}
      </aside>

      {/* Menu lateral (celular) */}
      {isMobileMenuOpen && <div className="md:hidden fixed inset-0 bg-black/60 z-50" onClick={() => setIsMobileMenuOpen(false)} />}
      <aside
        className={cn(
          "md:hidden fixed top-0 left-0 z-50 h-full w-[248px] flex flex-col border-r bg-sidebar transition-transform duration-300",
          isMobileMenuOpen ? "translate-x-0" : "-translate-x-full",
        )}
        aria-hidden={!isMobileMenuOpen}
      >
        <div className="flex items-center justify-between min-h-16 px-3.5 border-b">
          {logo}
          <button type="button" onClick={() => setIsMobileMenuOpen(false)} className="text-muted-foreground" aria-label="Fechar menu">
            <X className="h-5 w-5" />
          </button>
        </div>
        {nav}
        {rodape}
      </aside>

      <main className="flex-1 flex flex-col min-w-0">
        {/* Barra superior: seção atual e conta */}
        <header className="flex h-16 items-center justify-between gap-3 px-4 md:px-6 border-b bg-card sticky top-0 z-10">
          <div className="flex items-center gap-3 min-w-0">
            <button
              type="button"
              onClick={() => setIsMobileMenuOpen(true)}
              className="md:hidden p-2 -ml-2 rounded-[10px] border"
              aria-label="Abrir menu"
            >
              <Menu className="h-5 w-5" />
            </button>
            <div className="min-w-0">
              <div className="w-eyebrow truncate">WNR Audit{secao ? ` · ${secao.label}` : ""}</div>
              <div className="font-display text-[15px] font-bold truncate">{pagina?.name ?? "Auditoria de segurança"}</div>
            </div>
          </div>
          <div className="flex items-center gap-2">
            <a
              href="/tickets"
              className="hidden sm:inline-flex items-center gap-1.5 rounded-full border px-3.5 py-2 text-[13px] font-semibold hover:border-[var(--w-orange-line)] hover:text-[var(--w-accent-text)] transition-colors"
            >
              <ArrowLeft className="h-4 w-4" />
              Helpdesk
            </a>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <button type="button" className="w-avatar h-9 w-9 rounded-full flex items-center justify-center text-[13px]" aria-label="Minha conta">
                  {initials}
                </button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-60">
                <DropdownMenuLabel className="font-normal">
                  <div className="flex flex-col gap-1">
                    <p className="text-sm font-semibold leading-none">{displayName}</p>
                    {me?.fullName && <p className="text-xs leading-none text-muted-foreground">{me.email}</p>}
                  </div>
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={handleSignOut} className="cursor-pointer">
                  <LogOut className="mr-2 h-4 w-4" />
                  <span>Voltar ao Helpdesk</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </header>
        <div className="flex-1 p-4 md:p-6 lg:p-8">
          <div className="w-full w-up">
            {children}
          </div>
        </div>
      </main>
    </div>
  );
}
