'use client'

import Link from 'next/link'
import { usePathname } from 'next/navigation'
import {
  LayoutDashboard, PackageCheck, History, UserRound,
  ClipboardList, Boxes, Users, Building2, Inbox, HelpCircle, FileWarning,
  FileSpreadsheet, Truck,
} from 'lucide-react'
import {
  Sidebar, SidebarContent, SidebarFooter, SidebarGroup, SidebarGroupContent,
  SidebarGroupLabel, SidebarHeader, SidebarMenu, SidebarMenuButton, SidebarMenuItem,
  useSidebar,
} from '@/components/ui/sidebar'
import LogvaleLogo from './logvale-logo'
import { ReversaIcon } from './reversa-icon'
import SignOutButton from './sign-out-button'
import { cn } from '@/lib/utils'
import type { UserRole } from '@/types'

/** Itens que só aparecem com o recurso ligado (ver `AppSidebarProps.features`). */
type NavFeature = 'forever'

type NavItem = { title: string; url: string; icon: React.ElementType; feature?: NavFeature }

const NAV: Record<UserRole, { label: string; items: NavItem[] }[]> = {
  client: [
    {
      label: 'Devoluções',
      items: [
        { title: 'Pendentes',    url: '/cliente',                  icon: Inbox       },
        { title: 'NFs Pendentes', url: '/cliente/notas-pendentes', icon: FileWarning },
        { title: 'Histórico',    url: '/cliente/historico',        icon: History     },
      ],
    },
    {
      label: 'Conta',
      items: [
        { title: 'Perfil', url: '/cliente/perfil', icon: UserRound },
      ],
    },
  ],
  operator: [
    {
      label: 'Operação',
      items: [
        { title: 'Visão geral',       url: '/operador',                   icon: LayoutDashboard },
        { title: 'Recebimento',       url: '/operador/recebimento',       icon: PackageCheck    },
        { title: 'Tratativas',        url: '/operador/tratativas',        icon: ClipboardList   },
        { title: 'Forever',           url: '/operador/forever',           icon: Truck, feature: 'forever' },
        { title: 'Minhas Devoluções', url: '/operador/minhas-devolucoes', icon: Boxes           },
      ],
    },
  ],
  manager: [
    {
      label: 'Gestão',
      items: [
        { title: 'Visão geral',  url: '/admin',               icon: LayoutDashboard },
        { title: 'Devoluções',   url: '/admin/devolucoes',    icon: Boxes           },
        { title: 'Depositantes', url: '/admin/depositantes',  icon: Building2       },
        { title: 'Usuários',     url: '/admin/usuarios',      icon: Users           },
        { title: 'Relatórios',   url: '/admin/relatorios',    icon: FileSpreadsheet },
      ],
    },
  ],
}

interface AppSidebarProps {
  role: UserRole
  fullName: string
  email: string
  /** Contagens por url do item de menu. Zero ou ausente = sem badge. */
  badges?: Record<string, number>
  /** Recursos ligados: `forever` = fluxo Forever ativo (millenium_settings.active). */
  features?: Partial<Record<NavFeature, boolean>>
}

export function AppSidebar({ role, fullName, email, badges, features }: AppSidebarProps) {
  const { state } = useSidebar()
  const collapsed = state === 'collapsed'
  const pathname = usePathname()
  const sections = (NAV[role] ?? []).map((section) => ({
    ...section,
    items: section.items.filter((item) => !item.feature || features?.[item.feature]),
  }))

  const isActive = (url: string) => {
    const exactRoots = ['/cliente', '/operador', '/admin']
    return exactRoots.includes(url) ? pathname === url : pathname.startsWith(url)
  }

  const initials = fullName
    .split(' ')
    .map((p) => p[0])
    .filter(Boolean)
    .slice(0, 2)
    .join('')
    .toUpperCase()

  return (
    <Sidebar collapsible="icon" className="border-r">
      <SidebarHeader className="border-b border-sidebar-border">
        <Link
          href="/"
          className={cn('flex items-center gap-2.5 px-1.5 py-1.5 rounded-md hover:bg-sidebar-accent transition-colors', collapsed && 'justify-center px-0')}
        >
          {collapsed
            ? (
              <div className="h-8 w-8 rounded-lg bg-gradient-primary flex items-center justify-center">
                <ReversaIcon size={18} className="[&_path]:stroke-white" />
              </div>
            )
            : <LogvaleLogo variant="full" size="sm" className="ml-1" />
          }
        </Link>
      </SidebarHeader>

      <SidebarContent>
        {sections.map((section) => (
          <SidebarGroup key={section.label}>
            <SidebarGroupLabel>{section.label}</SidebarGroupLabel>
            <SidebarGroupContent>
              <SidebarMenu>
                {section.items.map((item) => {
                  const active = isActive(item.url)
                  const badge  = badges?.[item.url] ?? 0
                  return (
                    <SidebarMenuItem key={item.url}>
                      <SidebarMenuButton
                        asChild
                        isActive={active}
                        tooltip={badge > 0 ? `${item.title} (${badge})` : item.title}
                        className="h-9 transition-colors ease-quint"
                      >
                        <Link href={item.url} className="flex items-center gap-2.5">
                          <item.icon className="h-4 w-4 shrink-0" />
                          <span className="flex-1 truncate">{item.title}</span>
                          {!collapsed && badge > 0 && (
                            <span className="ml-auto inline-flex h-5 min-w-5 shrink-0 items-center justify-center rounded-full bg-amber-100 px-1.5 text-[11px] font-semibold text-amber-800">
                              {badge}
                            </span>
                          )}
                        </Link>
                      </SidebarMenuButton>
                    </SidebarMenuItem>
                  )
                })}
              </SidebarMenu>
            </SidebarGroupContent>
          </SidebarGroup>
        ))}
      </SidebarContent>

      <SidebarFooter className="border-t border-sidebar-border gap-1">
        <SidebarMenuButton
          asChild
          tooltip="Ajuda"
          className="h-9 transition-colors ease-quint"
        >
          <a
            href="/manual/manual-logvale.html"
            target="_blank"
            rel="noopener noreferrer"
            className="flex items-center gap-2.5"
          >
            <HelpCircle className="h-4 w-4 shrink-0" />
            <span>Ajuda</span>
          </a>
        </SidebarMenuButton>
        <div className={cn('flex items-center gap-2.5 px-2 py-1.5', collapsed && 'justify-center px-0')}>
          <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-gradient-primary text-xs font-semibold text-primary-foreground">
            {initials}
          </div>
          {!collapsed && (
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-medium text-sidebar-foreground">{fullName}</p>
              <p className="truncate text-xs text-muted-foreground">{email}</p>
            </div>
          )}
        </div>
        {!collapsed && <SignOutButton />}
      </SidebarFooter>
    </Sidebar>
  )
}
