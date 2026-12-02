// Every kind of alert, listed once (notification-service.ts creates them).
// category groups them in the UI; priority "high" = time-sensitive (louder
// on the phone); description says when it's sent (shown on the settings screens); appliesTo
// = the permissions that make it relevant - a person sees a type in their
// own settings only if they hold one of them (no approval alerts for someone
// who approves nothing).
export const NOTIFICATION_TYPES = {
  lead_assigned: {
    category: "leads", priority: "normal", label: "New lead assigned to you",
    description: "A lead becomes yours - sent to Field Sales, reassigned, escalated, or a new website/QR enquiry",
    appliesTo: ["leads.view", "leads.queue_view"],
  },
  leads_bulk_assigned: {
    category: "leads", priority: "normal", label: "Many leads assigned at once",
    description: "One summary when a bulk import or scheduled transfer gives you several leads",
    appliesTo: ["leads.view", "leads.queue_view"],
  },
  lead_reassigned_away: {
    category: "leads", priority: "normal", label: "Your lead moved to someone else",
    description: "Someone else moves one of your leads to another person",
    appliesTo: ["leads.view", "leads.queue_view"],
  },
  lead_waiting_for_field: {
    category: "leads", priority: "high", label: "Lead waiting for a field person",
    description: "A lead sent to Field Sales has nobody covering its pincode or city",
    appliesTo: ["leads.reassign"],
  },
  lead_shared: {
    category: "leads", priority: "normal", label: "Lead shared with you",
    description: "Someone shares one of their leads with you",
    appliesTo: ["leads.view", "leads.queue_view"],
  },
  activity_assigned: {
    category: "activities", priority: "normal", label: "Call, meeting or visit scheduled for you",
    description: "Someone else schedules a call, Teams meeting or site visit for you",
    appliesTo: ["activities.view"],
  },
  activity_reminder: {
    category: "activities", priority: "high", label: "Call, meeting or visit about to start",
    description: "15 minutes before a call, Teams meeting or site visit assigned to you",
    appliesTo: ["activities.view"],
  },
  activity_overdue: {
    category: "activities", priority: "normal", label: "Call, meeting or visit overdue",
    description: "One of yours is still not done an hour after its time",
    appliesTo: ["activities.view"],
  },
  daily_summary: {
    category: "activities", priority: "normal", label: "Morning summary",
    description: "At 9 AM (Monday-Saturday): today's calls, meetings and visits, what's overdue, and approvals waiting for you",
    appliesTo: ["activities.view"],
  },
  leave_approval_requested: {
    category: "approvals", priority: "normal", label: "Leave waiting for your approval",
    description: "Someone's leave request needs your decision",
    appliesTo: ["leave_requests.approve"],
  },
  leave_request_decided: {
    category: "approvals", priority: "normal", label: "Your leave approved or rejected",
    description: "A decision on a leave request you made",
    appliesTo: ["leave_requests.create"],
  },
  expense_approval_requested: {
    category: "approvals", priority: "normal", label: "Expense claim waiting for your approval",
    description: "Someone's expense claim needs your decision",
    appliesTo: ["expense_claims.approve"],
  },
  expense_claim_decided: {
    category: "approvals", priority: "normal", label: "Your expense claim approved or rejected",
    description: "A decision on an expense claim you made",
    appliesTo: ["expense_claims.create"],
  },
  expense_claim_paid: {
    category: "approvals", priority: "normal", label: "Your expense claim paid",
    description: "An approved claim of yours is marked paid",
    appliesTo: ["expense_claims.create"],
  },
  approval_overdue: {
    category: "approvals", priority: "high", label: "Approval waiting too long",
    description: "A leave request or expense claim waiting for you for 2 days; after 4 days the approver's manager is told too",
    appliesTo: ["leave_requests.approve", "expense_claims.approve"],
  },
  deal_won: {
    category: "deals", priority: "normal", label: "Deal won",
    description: "A deal of yours or your team's is marked won",
    appliesTo: ["opportunities.view"],
  },
  deal_lost: {
    category: "deals", priority: "normal", label: "Deal lost",
    description: "A deal of yours or your team's is marked lost",
    appliesTo: ["opportunities.view"],
  },
} as const;

export const CATEGORY_LABELS: Record<NotificationCategory, string> = {
  leads: "Leads",
  activities: "Reminders",
  approvals: "Approvals",
  deals: "Deals",
};

export type NotificationType = keyof typeof NOTIFICATION_TYPES;
export const NOTIFICATION_CATEGORIES = ["leads", "activities", "approvals", "deals"] as const;
export type NotificationCategory = (typeof NOTIFICATION_CATEGORIES)[number];

