import { useUnread } from "../follow/Updates";
import { readerUid } from "../reading/account";
import type { ReactNode } from "react";
import { Link, NavLink, useLocation } from "react-router-dom";
import { CalendarCheck, Clock, Heart, Home, Settings, Users } from "lucide-react";

const NAV_ITEMS = [
  { to: "/home/home", label: "首页", mobileLabel: "首页", Icon: Home },
  { to: "/home/favorites", label: "在线收藏", mobileLabel: "收藏", Icon: Heart },
  { to: "/home/following", label: "作者关注", mobileLabel: "关注", Icon: Users },
  { to: "/home/history", label: "浏览记录", mobileLabel: "记录", Icon: Clock },
  { to: "/home/daily", label: "签到", Icon: CalendarCheck },
  { to: "/home/settings", label: "设置", mobileLabel: "我的", Icon: Settings },
];

function Section(props: { title: string; children: ReactNode }) {
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-4 shadow-sm">
      <div className="mb-3 text-sm font-medium text-zinc-900">{props.title}</div>
      {props.children}
    </div>
  );
}

function MobileBottomNav() {
  const count = useUnread(readerUid());
  const { pathname } = useLocation();

  return (
    <div className="mobile-bottom-nav fixed left-0 right-0 z-30 px-4">
      <div className="glass glass-nav mx-auto flex w-full max-w-[900px] items-stretch rounded-[24px] p-1">
        {NAV_ITEMS.filter(({ mobileLabel }) => mobileLabel).map(({ to, mobileLabel, Icon }) => {
          const active =
            (to === "/home/home" ? pathname === to : pathname.startsWith(to)) ||
            (to === "/home/settings" &&
              (pathname.startsWith("/home/daily") || pathname.startsWith("/home/heatmap") || pathname.startsWith("/home/cached") || pathname === "/home/shared"));

          return (
            <Link
              key={to}
              to={to}
              replace
              title={mobileLabel}
              aria-current={active ? "page" : undefined}
              className={[
                "flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-[20px] px-1 py-2 transition-colors",
                active ? "bg-accent/[0.12] font-medium text-accent" : "text-zinc-500 hover:text-zinc-800",
              ].join(" ")}
            >
              <span
                className={`h-[3px] w-4 rounded-full ${active ? "bg-accent" : ""}`}
                aria-hidden="true"
              />
              <span className="relative"><Icon className="h-5 w-5" aria-hidden="true" />
                {mobileLabel==="关注" && count>0 && <span aria-label={count+" 条未读"} className="absolute -right-1 -top-0.5 h-2 w-2 rounded-full bg-red-500"/>}
              </span>
              <span className="truncate text-[10px]">{mobileLabel}</span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

export default function SideNav(props: {
  variant?: "sidebar" | "bottom";
  user?: { username: string; uid: unknown; level?: number; levelName?: string };
}) {
  const variant = props.variant ?? "sidebar";
  const { pathname } = useLocation();

  if (variant === "bottom") {
    return <MobileBottomNav />;
  }

  const navLinkClass = ({ isActive }: { isActive: boolean }) =>
    [
      "flex h-10 items-center rounded-md border px-3 text-left",
      isActive ? "nav-active" : "border-zinc-200 bg-white text-zinc-600 hover:bg-zinc-50",
    ].join(" ");

  return (
    <div className="flex flex-col gap-3">
      <Section title="导航">
        <div className="flex flex-col gap-2 text-sm">
          {NAV_ITEMS.map(({ to, label, mobileLabel, Icon }) => (
            <NavLink
              key={to}
              to={to}
              replace={Boolean(mobileLabel)}
              end={to === "/home/home"}
              className={({ isActive }) => navLinkClass({ isActive: isActive || (to === "/home/settings" && pathname === "/home/shared") })}
              aria-current={to === "/home/settings" && pathname === "/home/shared" ? "page" : undefined}
            >
              <span className="flex items-center gap-2 leading-none">
                <Icon className="h-4 w-4" />
                {label}
              </span>
            </NavLink>
          ))}
        </div>
      </Section>

      {props.user ? (
        <Section title="登录信息">
          <div className="space-y-1 text-sm text-zinc-700">
            <div>{props.user.username}</div>
            <div>UID：{String(props.user.uid)}</div>
            {props.user.level != null ? <div>等级：LV{props.user.level}</div> : null}
            {props.user.levelName ? <div>称号：{props.user.levelName}</div> : null}
          </div>
        </Section>
      ) : null}
    </div>
  );
}
