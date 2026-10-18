-- Slice 10: money (REQUIREMENTS §17–23). Amounts are integers in paise; dates are plain dates (IST).
-- Company finances are visible only with a 'finance' permission (founders/co-founder have it).
-- Employees see their assigned projects (without prices) and their own pay, nothing else.

-- Founder or co-founder, in a verified admin session.
create function is_founder() returns boolean
language sql stable security definer set search_path = public as $$
  select staff_session() and exists (select 1 from staff where user_id = auth.uid() and active and role in ('founder', 'cofounder'))
$$;

-- ===== Per-offering default payment policy (REQUIREMENTS §21) =====
-- {"trial": true, "trialDays": 14, "balanceDays": 5} or {"trial": false, "advancePct": 40, "balanceDays": 5}.
-- Null means the confirmed default (trial policy). Projects copy it, so changing it never changes agreements.
alter table offerings add column payment_policy jsonb
  check (payment_policy is null or (jsonb_typeof(payment_policy) = 'object'
    and coalesce((payment_policy ->> 'trialDays')::int, 14) between 1 and 365
    and coalesce((payment_policy ->> 'advancePct')::int, 0) between 0 and 100
    and coalesce((payment_policy ->> 'balanceDays')::int, 5) between 0 and 365));

create function guard_policy() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.payment_policy is distinct from old.payment_policy and auth.uid() is not null and not is_founder() then
    raise exception 'only_founders_change_policy';
  end if;
  return new;
end $$;
create trigger offerings_policy before insert or update on offerings for each row execute function guard_policy();

-- ===== Customers and projects =====
create table customers (
  id uuid primary key default gen_random_uuid(),
  name text not null check (length(name) between 1 and 120),
  business text check (length(business) <= 160),
  email text check (email ~* '^[^@\s]+@[^@\s]+\.[^@\s]+$'),
  phone text check (phone ~ '^[0-9+()\s-]{7,20}$'),
  enquiry_id uuid references enquiries (id) on delete set null,
  notes text check (length(notes) <= 2000),
  created_at timestamptz not null default now()
);

create table projects (
  id uuid primary key default gen_random_uuid(),
  customer_id uuid not null references customers (id) on delete restrict,
  title text not null check (length(title) between 1 and 160),
  offering_ids uuid[] not null default '{}',
  agreed_price bigint check (agreed_price >= 0),          -- null until agreed (REQUIREMENTS §22)
  terms jsonb not null default '{"trial": true, "trialDays": 14, "balanceDays": 5}'
    check (jsonb_typeof(terms) = 'object'
      and coalesce((terms ->> 'trialDays')::int, 14) between 1 and 365
      and coalesce((terms ->> 'advancePct')::int, 0) between 0 and 100
      and coalesce((terms ->> 'balanceDays')::int, 5) between 0 and 365),   -- the accepted terms, copied (§21)
  status text not null default 'proposal'
    check (status in ('proposal', 'active', 'delivered', 'completed', 'rejected', 'cancelled')),
  started_on date, design_approved_on date, delivered_on date, completed_on date, rejected_on date,
  support_months int check (support_months between 0 and 120),   -- per project (REQUIREMENTS §23)
  revision_limit int check (revision_limit between 0 and 100),
  revisions_used int not null default 0 check (revisions_used >= 0),
  notes text check (length(notes) <= 4000),
  created_at timestamptz not null default now()
);

-- Payment terms are the founders' call (REQUIREMENTS §14, §21). Anyone else creating a project gets the
-- chosen service's default terms; only founders can change a project's terms afterwards.
create function guard_terms() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is null or is_founder() then return new; end if;
  if tg_op = 'INSERT' then
    new.terms := coalesce(
      (select payment_policy from offerings where id = any (new.offering_ids) and payment_policy is not null order by name limit 1),
      '{"trial": true, "trialDays": 14, "balanceDays": 5}');
  elsif new.terms is distinct from old.terms then
    raise exception 'only_founders_change_policy';
  end if;
  return new;
end $$;
create trigger projects_terms before insert or update on projects for each row execute function guard_terms();

-- Employees on a project and their agreed fee (REQUIREMENTS §18).
create table assignments (
  project_id uuid not null references projects (id) on delete restrict,
  staff_id uuid not null references staff (user_id) on delete restrict,
  fee bigint not null default 0 check (fee >= 0),
  primary key (project_id, staff_id)
);

-- ===== Money in and out =====
create table payments (
  id uuid primary key default gen_random_uuid(),
  project_id uuid not null references projects (id) on delete restrict,
  kind text not null default 'payment' check (kind in ('payment', 'refund')),
  amount bigint not null check (amount > 0),
  method text not null check (method in ('gateway', 'payment_link', 'bank_transfer', 'upi')),  -- no cash (§19)
  paid_on date not null,
  reference text check (length(reference) <= 120),       -- UTR / transaction id
  source text not null default 'manual' check (source in ('manual', 'import')),
  note text check (length(note) <= 500),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);
-- The same bank/UPI reference is never counted twice, whether typed in or imported (§19).
create unique index payments_reference on payments (method, lower(reference)) where reference is not null and reference <> '';

create table employee_payments (
  id uuid primary key default gen_random_uuid(),
  staff_id uuid not null references staff (user_id) on delete restrict,
  project_id uuid references projects (id) on delete restrict,   -- null for monthly pay
  amount bigint not null check (amount > 0),
  paid_on date not null,
  note text check (length(note) <= 500),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

create table expenses (
  id uuid primary key default gen_random_uuid(),
  category text not null check (length(category) between 1 and 60),
  amount bigint not null check (amount > 0),
  spent_on date not null,
  project_id uuid references projects (id) on delete restrict,
  employee_payment_id uuid unique references employee_payments (id) on delete cascade,
  note text check (length(note) <= 500),
  created_by uuid default auth.uid(),
  created_at timestamptz not null default now()
);

-- Employee pay is recorded under Expenses, linked to the project (§18). Kept in step automatically.
create function employee_pay_expense() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if tg_op = 'INSERT' then
    insert into expenses (category, amount, spent_on, project_id, employee_payment_id, note, created_by)
    values ('Employee pay', new.amount, new.paid_on, new.project_id, new.id, new.note, new.created_by);
  else
    update expenses set amount = new.amount, spent_on = new.paid_on, project_id = new.project_id, note = new.note
    where employee_payment_id = new.id;
  end if;
  return new;
end $$;
create trigger employee_pay_to_expense after insert or update on employee_payments for each row execute function employee_pay_expense();

-- Who recorded it is always the signed-in person.
create function stamp_creator() returns trigger
language plpgsql as $$ begin new.created_by := coalesce(auth.uid(), new.created_by); return new; end $$;
create trigger payments_creator before insert on payments for each row execute function stamp_creator();
create trigger employee_payments_creator before insert on employee_payments for each row execute function stamp_creator();
create trigger expenses_creator before insert on expenses for each row execute function stamp_creator();

-- Employees see the projects they're assigned to, without prices or terms (§15).
create view my_projects as
  select p.id, p.title, p.status, p.offering_ids, p.started_on, p.delivered_on, p.completed_on,
         p.support_months, p.revision_limit, p.revisions_used, c.name as customer_name, c.business as customer_business
  from projects p join customers c on c.id = p.customer_id
  where is_staff() and exists (select 1 from assignments a where a.project_id = p.id and a.staff_id = auth.uid());

-- ===== Row-level security =====
alter table customers enable row level security;
alter table projects enable row level security;
alter table assignments enable row level security;
alter table payments enable row level security;
alter table employee_payments enable row level security;
alter table expenses enable row level security;

create policy customers_read on customers for select using (has_perm('finance', 'view'));
create policy customers_add on customers for insert with check (has_perm('finance', 'add'));
create policy customers_edit on customers for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy customers_del on customers for delete using (has_perm('finance', 'delete'));

create policy projects_read on projects for select using (has_perm('finance', 'view'));
create policy projects_add on projects for insert with check (has_perm('finance', 'add'));
create policy projects_edit on projects for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy projects_del on projects for delete using (has_perm('finance', 'delete'));

create policy assignments_read on assignments for select using (has_perm('finance', 'view') or (staff_id = auth.uid() and is_staff()));
create policy assignments_add on assignments for insert with check (has_perm('finance', 'add'));
create policy assignments_edit on assignments for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy assignments_del on assignments for delete using (has_perm('finance', 'delete'));

create policy payments_read on payments for select using (has_perm('finance', 'view'));
create policy payments_add on payments for insert with check (has_perm('finance', 'add'));
create policy payments_edit on payments for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy payments_del on payments for delete using (has_perm('finance', 'delete'));

create policy emp_pay_read on employee_payments for select using (has_perm('finance', 'view') or (staff_id = auth.uid() and is_staff()));
create policy emp_pay_add on employee_payments for insert with check (has_perm('finance', 'add'));
create policy emp_pay_edit on employee_payments for update using (has_perm('finance', 'edit')) with check (has_perm('finance', 'edit'));
create policy emp_pay_del on employee_payments for delete using (has_perm('finance', 'delete'));

create policy expenses_read on expenses for select using (has_perm('finance', 'view'));
create policy expenses_add on expenses for insert with check (has_perm('finance', 'add') and employee_payment_id is null);
create policy expenses_edit on expenses for update using (has_perm('finance', 'edit') and employee_payment_id is null) with check (has_perm('finance', 'edit'));
create policy expenses_del on expenses for delete using (has_perm('finance', 'delete') and employee_payment_id is null);

revoke all on customers, projects, assignments, payments, employee_payments, expenses from anon;
revoke all on my_projects from anon;
grant select on my_projects to authenticated;

-- History for every money table (REQUIREMENTS §28).
create trigger audit_customers after insert or update or delete on customers for each row execute function audit();
create trigger audit_projects after insert or update or delete on projects for each row execute function audit();
create trigger audit_assignments after insert or update or delete on assignments for each row execute function audit();
create trigger audit_payments after insert or update or delete on payments for each row execute function audit();
create trigger audit_employee_payments after insert or update or delete on employee_payments for each row execute function audit();
create trigger audit_expenses after insert or update or delete on expenses for each row execute function audit();
