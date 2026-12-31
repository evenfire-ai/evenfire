#!/usr/bin/perl
# Stateful kubectl stub for the Slack bot identity lane tests
# (scripts/tests/test-slack-bot-identity-lane.sh and
# scripts/tests/slack-bot-identity-lane.test.mjs, which runs mode A only). The
# tests copy it to <work>/bin/kubectl, first on PATH, so no case can reach a
# cluster.
#
# It plays the profile far enough for the lane's setup to finish (in mode C,
# also its replay and its log wait), keeps the
# cluster state in a JSON file, and answers each signal the way the probed
# kubectl does (kubectl-signal-probe.txt). Every call appends `start <args>` to
# the call log at entry (after a `stall=` action, see below) and `done <args>`
# at a normal end; a state change is
# applied only at the end of the call, so a call that a signal ends changes
# nothing.
#
# Environment (all required):
#   SLACK_LANE_STUB_DIR    directory holding `state.json` (written by the test
#                          before the run), `actions` (may be empty), `calls.log`
#                          and the marker files; in mode C also `replay.json`
#                          `channel-reader.log` and `fake-slack-provider.log`,
#                          and `channel-reader-late.log`
#                          when `state.json` sets `windowLateAfterSeconds`
#                          (written by the test). Each `create -f -` appends its
#                          stdin and a newline to `create-input.json` there
#   SLACK_LANE_STUB_TABLE  the probe table
#   SLACK_LANE_STUB_MODE   A: the `create -f -` of the channels, setup's last
#                          call, creates them and then exits 1, so cleanup runs
#                          with every run flag true before the settle wait.
#                          B: setup completes and the
#                          replay fails, so cleanup runs after the settle wait.
#                          C: setup completes as in B, the replay prints
#                          `replay.json` and sets `replayed` in `state.json`.
#                          channel-reader's pod log is read whole, with no
#                          time filter: every read prints the
#                          hand-off server's listening line and one connect line
#                          per app in `slackConnected`, and a read after
#                          the replay (a window read) also prints
#                          `channel-reader.log` and records its start time in
#                          `state.json` (`windowReadAt`). When `state.json`
#                          sets `windowLateAfterSeconds`, a window read that
#                          starts at least that many seconds after the first
#                          one also prints `channel-reader-late.log`. The fake
#                          provider's log prints `fake-slack-provider.log` once
#                          `replayed` is set, and nothing before; the approval
#                          reader's log prints nothing. A
#                          missing file ends the call with exit 98. A and B
#                          never open them.
#   SLACK_LANE_STUB_IMAGE  the image `get pods -A` reports as running
#
# control-postgres: the stub answers five psql command lines of the scenarios, with
# the fixture's team, human and email written out, the three of the access checks
# (below), and no other. `state.json` may
# set `db`; each key it omits has its default, the T2 seed's value except for the
# id: `fixtureUsers` 1 (active users with the fixture email), `fixtureUserId`
# 00000000-0000-4000-8000-000000000001 (that user's id),
# `laneIdentities` 0 and `laneUnmatched` 0 (the fixture team's rows in
# external_channel_identities and in external_channel_unmatched_senders, which
# also holds senders matched to a user who may not use the channel),
# `emailLinkOrigin` "email" (the origin the email-link read returns once
# `replayed` is set; null: no row). The cleanup delete adds 1 to `db.cleanups`
# and zeroes the counts.
#
# The access checks (mode C). The stub answers the command lines of run_admission
# and of its cleanup, and keeps in `state.json` under `admission`:
#   mode, users   the stored access of lane-slack-a, set by `set-access`
#   agent         whether the second person holds the agent
#   member        the email of the active second person (absent: no such user)
#   openedAt      true once an open channel gave the agent to everyone, until the
#                 grant cleanup deletes those rows
#   log, notices  the channel-reader lines and the fake provider lines added by the
#                 messages sent so far
#   operations    the admin operations done, in order, without their secrets
# `identityMode` (default "legacy") is the kind of accounts control-api names; with
# "canonical" the login takes the address admin@evenfire.local instead of the
# username. A test may set `admissionOutcome`
# ({"<number>": "admitted|refused|read-failed|none"}) to give
# a message another answer than the one its state asks for, `admissionNotice`
# ({"<number>": true|false}) to do the same for its notice, and
# `admissionOrigin` (default "email"; null: no row) for the identity read. The
# secret of a call is checked against the environment's ADMIN_PASSWORD or the
# session of the login, and is written to no file.
#
# `state.json` fields about channel-reader's redirect to the fake provider:
#   nodeOptions               NODE_OPTIONS of clerum-channel-reader-config
#                             (empty: the key is absent)
#   slackConnected            the Slack user names channel-reader logs as
#                             connected
#   createdKinds              (written here) the kinds of each `create -f -`
#   nodeOptionsAtChannelCreate, nodeOptionsAtChannelDelete
#                             (written here) nodeOptions when a channel was last
#                             created or deleted
#
# `actions` has one line per action: `<action> <occurrence> <command substring>`.
# The occurrence counts the calls whose command line (after `--context <name>`)
# contains the substring, from 1. For every action but `stall=` it counts only
# the calls that logged `start`; for `stall=` it counts every entry, including
# a call a signal ends during its stall. Actions:
#   block=<seconds>  write `marker-<line>` in the stub directory, then sleep
#   hang             write `marker-<line>`, then sleep until killed
#   fail=<status>    end with that status without answering (`fail <args>`)
#   revision=<value> set channel-reader's credentials revision at entry
#   stall=<seconds>  before `start` is logged: write `marker-<line>`, then sleep.
#                    A call that a signal ends during its stall logs nothing.
use strict;
use warnings;
use Fcntl qw(:flock);
use JSON::PP ();
use Time::HiRes qw(time sleep);

sub fatal {
  print STDERR "kubectl stub: $_[0]\n";
  exit 98;
}

my %signal_number = (HUP => 1, INT => 2, QUIT => 3, TERM => 15);

my $dir = $ENV{SLACK_LANE_STUB_DIR} // fatal('SLACK_LANE_STUB_DIR is not set');
my $table = $ENV{SLACK_LANE_STUB_TABLE} // fatal('SLACK_LANE_STUB_TABLE is not set');
my $mode = $ENV{SLACK_LANE_STUB_MODE} // fatal('SLACK_LANE_STUB_MODE is not set');
my $image = $ENV{SLACK_LANE_STUB_IMAGE} // fatal('SLACK_LANE_STUB_IMAGE is not set');
fatal("SLACK_LANE_STUB_MODE must be A, B or C, not '$mode'")
  unless $mode eq 'A' || $mode eq 'B' || $mode eq 'C';

# The sign-in of scripts/lib/admin-login.sh passes its program as an argument. The
# call log has one line per call, so the program is written as `<program>` there,
# after a look that the password is not in it.
for (@ARGV) {
  next unless /\n/;
  fatal('the admin password is in a kubectl argument')
    if ($ENV{ADMIN_PASSWORD} // '') ne '' && index($_, $ENV{ADMIN_PASSWORD}) >= 0;
  $_ = '<program>';
}
my @argv = @ARGV;
if (@argv >= 2 && $argv[0] eq '--context') {
  splice @argv, 0, 2;
}
my $line = join ' ', @argv;
my $logged = join ' ', @ARGV;

# The probe measured five verb classes. Reads (`get`, `logs`, `exec`) take the
# `get` rows and writes (`create`, `apply`) the `set-env` rows.
sub verb_class {
  return 'rollout-status' if $line =~ /(?:^| )rollout status /;
  return 'delete' if $line =~ /(?:^| )delete /;
  return 'patch' if $line =~ /(?:^| )patch /;
  return 'set-env' if $line =~ /(?:^| )(?:set env|create|apply) /;
  return 'get' if $line =~ /(?:^| )(?:get|logs|exec) /;
  fatal("no verb class for '$line'");
}

# Signal handling from the probe table, per signal for this verb class:
#   ends with 128+n in both shapes            -> default action
#   ends with 128+n in A, still running in B  -> left as inherited
#   ends with the same status k in both       -> a handler that exits k
sub set_signal_handling {
  my ($class) = @_;
  my %verdict;
  open my $fh, '<', $table or fatal("cannot read $table: $!");
  while (my $row = <$fh>) {
    next if $row =~ /^\s*(?:#|$)/;
    my ($verb, $sig, $shape, $v) = split ' ', $row;
    fatal("malformed probe row: $row") unless defined $v;
    $verdict{"$verb $sig $shape"} = $v;
  }
  close $fh;
  for my $sig (sort keys %signal_number) {
    my $a = $verdict{"$class $sig A"} // fatal("probe table has no $class $sig A row");
    my $b = $verdict{"$class $sig B"} // fatal("probe table has no $class $sig B row");
    my $by_signal = 'status=' . (128 + $signal_number{$sig});
    if ($a eq $by_signal && $b eq $by_signal) {
      $SIG{$sig} = 'DEFAULT';
    } elsif ($a eq $by_signal && $b eq 'running') {
      # Left as inherited: a background child of the lane's cleanup ignores it.
    } elsif ($a eq $b && $a =~ /^status=(\d+)$/) {
      my $status = $1;
      $SIG{$sig} = sub { exit $status };
    } else {
      fatal("unsupported probe verdicts for $class $sig: A=$a B=$b");
    }
  }
}

set_signal_handling(verb_class());

sub with_lock {
  my ($code) = @_;
  open my $lock, '>>', "$dir/lock" or fatal("cannot open $dir/lock: $!");
  flock $lock, LOCK_EX or fatal("cannot lock $dir/lock: $!");
  my @result = $code->();
  close $lock;
  return @result;
}

sub append_log {
  my ($text) = @_;
  with_lock(sub {
    open my $fh, '>>', "$dir/calls.log" or fatal("cannot write $dir/calls.log: $!");
    print {$fh} "$text\n";
    close $fh or fatal("cannot close $dir/calls.log: $!");
  });
}

sub read_state {
  open my $fh, '<', "$dir/state.json" or fatal("cannot read $dir/state.json: $!");
  local $/;
  my $text = <$fh>;
  close $fh;
  return JSON::PP->new->decode($text);
}

# Mode C only: the text of a file the test wrote in the stub directory.
sub read_fixture {
  my ($path) = @_;
  open my $fh, '<', $path or fatal("cannot read $path: $!");
  local $/;
  # Slurping an empty file gives ''; undef means the read itself failed.
  my $text = <$fh> // fatal("cannot read $path: $!");
  close $fh;
  return $text;
}

sub write_state {
  my ($state) = @_;
  my $tmp = "$dir/state.json.$$";
  open my $fh, '>', $tmp or fatal("cannot write $tmp: $!");
  print {$fh} JSON::PP->new->canonical->pretty->encode($state);
  close $fh or fatal("cannot close $tmp: $!");
  rename $tmp, "$dir/state.json" or fatal("cannot rename $tmp: $!");
}

# `stall=` lines act before `start` is logged, to play a call that stalls
# before it runs (a slow process start). Their occurrence counts every entry of
# a matching call, including one a signal ends during its stall, so it is kept
# in `stallCounters`, apart from `counters`. Only well-formed `stall=` lines are
# read here; any other line, malformed ones included, is left to the action
# pass below, which fails after `start`.
my @stalls;
if (open my $sfh, '<', "$dir/actions") {
  my $n = 0;
  while (my $row = <$sfh>) {
    $n++;
    chomp $row;
    my ($seconds, $occurrence, $substring) =
      $row =~ /^stall=(\d+(?:\.\d+)?) (\d+) (.+)$/ or next;
    push @stalls, [$n, $seconds, $occurrence] if index($line, $substring) >= 0;
  }
  close $sfh;
}
if (@stalls) {
  my @due = with_lock(sub {
    my @hits;
    my $state = read_state();
    for my $stall (@stalls) {
      my ($n, $seconds, $occurrence) = @$stall;
      my $seen = ++$state->{stallCounters}{$n};
      push @hits, [$n, $seconds] if $seen == $occurrence;
    }
    write_state($state);
    return @hits;
  });
  # The sleep runs after the lock is released, so a stalled call never holds
  # `lock` and the next call goes ahead.
  for my $hit (@due) {
    my ($n, $seconds) = @$hit;
    open my $marker, '>', "$dir/marker-$n" or fatal("cannot write $dir/marker-$n: $!");
    print {$marker} "$$\n";
    close $marker;
    my $end = time + $seconds;
    while ((my $left = $end - time) > 0) {
      sleep($left < 0.2 ? $left : 0.2);
    }
  }
}

append_log("start $logged");

my $stdin = '';
if ($line eq 'create -f -') {
  local $/;
  $stdin = <STDIN> // '';
}
my $control_api_exec = '-n control-plane exec deployment/control-api -i -c control-api -- node -';
my $sign_in_exec = "${control_api_exec}e <program>";
if ($line eq $control_api_exec || $line eq $sign_in_exec) {
  local $/;
  $stdin = <STDIN> // '';
}

# Count this call against every action line and collect the ones that fire.
my @fired = with_lock(sub {
  my @hits;
  my $state = read_state();
  open my $fh, '<', "$dir/actions" or fatal("cannot read $dir/actions: $!");
  my $n = 0;
  while (my $row = <$fh>) {
    $n++;
    chomp $row;
    next if $row =~ /^\s*$/;
    my ($action, $occurrence, $substring) = $row =~ /^(\S+) (\d+) (.+)$/
      or fatal("malformed action line $n: $row");
    next if $action =~ /^stall=\d+(?:\.\d+)?$/;
    next unless index($line, $substring) >= 0;
    my $seen = ++$state->{counters}{$n};
    push @hits, [$n, $action] if $seen == $occurrence;
  }
  close $fh;
  for my $hit (@hits) {
    if ($hit->[1] =~ /^revision=(\S+)$/) {
      $state->{revision} = $1;
    }
  }
  write_state($state);
  return @hits;
});

for my $hit (@fired) {
  my ($n, $action) = @$hit;
  next if $action =~ /^revision=/;
  if ($action =~ /^fail=(\d+)$/) {
    append_log("fail $logged");
    exit $1;
  }
  my $seconds;
  if ($action eq 'hang') {
    $seconds = 3600;
  } elsif ($action =~ /^block=(\d+(?:\.\d+)?)$/) {
    $seconds = $1;
  } else {
    fatal("unknown action '$action' on line $n");
  }
  open my $marker, '>', "$dir/marker-$n" or fatal("cannot write $dir/marker-$n: $!");
  print {$marker} "$$\n";
  close $marker;
  my $end = time + $seconds;
  while ((my $left = $end - time) > 0) {
    sleep($left < 0.2 ? $left : 0.2);
  }
}

my $member_id = '00000000-0000-4000-8000-000000000002';

sub manifest_objects {
  my ($file) = @_;
  open my $fh, '<', $file or fatal("cannot read $file: $!");
  my (@objects, $kind);
  while (my $row = <$fh>) {
    if ($row =~ /^kind: (\S+)/) {
      $kind = lc $1;
    } elsif (defined $kind && $row =~ /^  name: (\S+)/) {
      push @objects, "$kind/$1";
      undef $kind;
    }
  }
  close $fh;
  fatal("no object in $file") unless @objects;
  return @objects;
}

# The resource name the API server puts in its NotFound and AlreadyExists
# messages: the plural, then `.<group>` for a resource outside the core group
# (apimachinery's GroupResource.String). The CRD's group is clerum.io
# (charts/clerum-crds/crds/communicationchannel.yaml).
sub resource_of {
  my ($kind) = @_;
  return 'communicationchannels.clerum.io' if $kind eq 'communicationchannel';
  return 'secrets' if $kind eq 'secret';
  return 'configmaps' if $kind eq 'configmap';
  fatal("no resource name for kind '$kind'");
}

# What control-api answers to one request of the sign-in, as the program of
# scripts/lib/admin-login.sh prints it: status, session, new line, body.
sub sign_in_answer {
  my ($state, $asked) = @_;
  my $admission = $state->{admission} //= {};
  my $json = JSON::PP->new->canonical;
  my $accounts = $state->{identityMode} // 'legacy';
  my ($path) = $asked->{url} =~ m{^http://localhost:\d+/api/v1/admin/auth/(\w+)$}
    or fatal("unknown address of the sign-in '$asked->{url}'");
  return qq(200 \n{"identityMode":"$accounts","setup":"done"}) if "$asked->{method} $path" eq 'GET capabilities';
  fatal("unknown request of the sign-in '$asked->{method} $path'") unless "$asked->{method} $path" eq 'POST login';
  my %expected = (
    ($accounts eq 'legacy' ? (username => 'admin') : (email => 'admin@evenfire.local')),
    password => $ENV{ADMIN_PASSWORD} // '',
  );
  return qq(401 \n{"error":"Unauthorized"})
    unless $json->encode($json->decode($asked->{body})) eq $json->encode(\%expected);
  push @{ $admission->{operations} }, 'login';
  return qq(200 fixture-admin-session\n{"me":{}});
}

# What the program of admin-operations.cjs prints in the control-api pod for one
# operation, from the state: (stdout, message of a failure).
sub admin_answer {
  my ($state, $call) = @_;
  my $admission = $state->{admission} //= {};
  my ($operation, $input) = @$call{qw(operation input)};
  my $session = 'fixture-admin-session';
  return ('', "$operation: HTTP 401 Unauthorized") unless ($call->{session} // '') eq $session;
  my $json = JSON::PP->new->canonical;
  if ($operation eq 'set-access' && $input->{channel} eq 'lane-slack-a') {
    my $everyone;
    if ($input->{mode} eq 'workspace') {
      $everyone = { agent => 'chatllm', users => 1 };
      $admission->{openedAt} = JSON::PP::true;
      $admission->{agent} = JSON::PP::true if defined $admission->{member};
    }
    $admission->{mode} = $input->{mode};
    push @{ $admission->{operations} }, "set-access $input->{mode}";
    return ($json->encode({ channel => 'lane-slack-a', mode => $input->{mode}, grantedEveryone => $everyone }) . "\n", '');
  }
  if ($operation eq 'create-user' && $input->{email} =~ /^slack-lane-member-\d+\@evenfire\.local$/) {
    return ('', 'POST /api/v1/admin/users: HTTP 409 email_already_exists') if defined $admission->{member};
    $admission->{member} = $input->{email};
    $admission->{agent} = JSON::PP::true if ($admission->{mode} // '') eq 'workspace';
    push @{ $admission->{operations} }, 'create-user';
    return (qq({"id":"$member_id"}\n), '');
  }
  if ($operation eq 'revoke-agent' && $input->{userId} eq $member_id && $input->{agent} eq 'chatllm') {
    return ('', 'the user does not hold chatllm') unless $admission->{agent};
    $admission->{agent} = JSON::PP::false;
    push @{ $admission->{operations} }, 'revoke-agent';
    return (qq({"userId":"$member_id","agentNames":[]}\n), '');
  }
  if ($operation eq 'retire-user' && $input->{idempotencyKey} =~ /^slack-lane-\d+$/) {
    push @{ $admission->{operations} }, 'retire-user';
    return (qq({"retired":null}\n), '')
      unless defined $admission->{member} && $admission->{member} eq $input->{email};
    delete $admission->{member};
    return (qq({"retired":"$member_id"}\n), '');
  }
  fatal("unknown admin operation '$operation'");
}

# channel-reader's lines (channel-reader/src/main.ts) and the fake provider's
# notice line for one message of the second person.
sub admission_message {
  my ($state, $number, $event_id) = @_;
  my $admission = $state->{admission} //= {};
  my $admitted = $admission->{agent} && ($admission->{mode} // '') eq 'workspace';
  my $outcome = ($state->{admissionOutcome} // {})->{$number} // ($admitted ? 'admitted' : 'refused');
  my $log = "[Main]   Provider Event: $event_id\n";
  $log .= "[Main] Forwarding message to mcp-host...\n" if $outcome eq 'admitted';
  $log .= qq({"level":"warn","msg":"slack_context_read_failed","reason":"slack_unavailable","channelId":"C00000001"}\n)
    if $outcome eq 'read-failed';
  if ($outcome eq 'refused') {
    # One notice for each refused message: they all mention the bot, and the phase
    # sends fewer than the hourly limit. A case sets another number.
    my $notices = ($state->{admissionNotices} // {})->{$number} // 1;
    $admission->{notices} .= qq({"event":"chat.postEphemeral","app":"A","ok":true,"user":"U00000002"}\n) x $notices;
    $log .= "[Main] Ignoring unauthorized slack message from U00000002 in C00000001\n";
  }
  $admission->{log} .= $log;
}

my $state = read_state();
my $status = 0;
my $out = '';
my $err = '';
my $root_env = 'WORKFLOW_APPROVAL_SLACK_API_ROOT';
my $psql = '-n control-plane exec deployment/control-postgres -- psql -U postgres -d profiles -tA -v ON_ERROR_STOP=1 -c ';
my $team = q{'T00000001'};
my $email = q{'admin@evenfire.local'};
my %sql = (
  laneRows => "SELECT (SELECT count(*) FROM external_channel_identities WHERE provider_scope_id = $team), "
    . "(SELECT count(*) FROM external_channel_unmatched_senders WHERE provider_scope_id = $team)",
  fixtureUsers => "SELECT count(*) FROM users WHERE lower(email) = lower($email) AND lifecycle_state = 'active'",
  fixtureUserId => "SELECT id FROM users WHERE lower(email) = lower($email) AND lifecycle_state = 'active'",
  emailLink => 'SELECT i.origin FROM external_channel_identities i JOIN users u ON u.id = i.user_id '
    . "WHERE i.medium = 'slack' AND i.provider_scope_id = $team AND i.provider_account_id = 'U00000001' "
    . "AND i.disabled_at IS NULL AND lower(u.email) = lower($email)",
  cleanup => "DELETE FROM external_channel_identities WHERE provider_scope_id = $team; "
    . "DELETE FROM external_channel_unmatched_senders WHERE provider_scope_id = $team; "
    . "DELETE FROM workflow_approval_medium_accounts WHERE medium = 'slack' AND provider_workspace_id = $team AND projected",
);
my %db_seed = (
  fixtureUsers => 1,
  fixtureUserId => '00000000-0000-4000-8000-000000000001',
  laneIdentities => 0,
  laneUnmatched => 0,
  emailLinkOrigin => 'email',
);
my $db = { %db_seed, %{ $state->{db} // {} } };
my $timestamp = '2026-12-21 21:55:33.674092+00';
my %admission_sql = (
  now => 'SELECT now()',
  identity => "SELECT origin FROM external_channel_identities WHERE medium = 'slack' AND provider_scope_id = $team "
    . "AND provider_account_id = 'U00000002' AND user_id = '$member_id' AND disabled_at IS NULL",
  grants => "DELETE FROM user_agents WHERE agent_name = 'chatllm' AND created_at >= '$timestamp'; "
    . "DELETE FROM user_contexts WHERE context_id = 'context1' AND created_at >= '$timestamp'",
);
my $reader_config = 'clerum-channel-reader-config';

if ($line =~ /^-n control-plane get deployment control-api -o jsonpath=\S*$root_env/) {
  $out = $state->{env};
} elsif ($line eq "-n channels get configmap $reader_config -o jsonpath={.data.NODE_OPTIONS}") {
  $out = $state->{nodeOptions};
} elsif ($line =~ /^-n channels patch configmap $reader_config --type=merge -p (\{.+\})$/) {
  # A merge patch: null removes the key.
  my $data = JSON::PP->new->decode($1)->{data};
  fatal("unexpected patch '$line'") unless join(',', sort keys %$data) eq 'NODE_OPTIONS';
  $state->{nodeOptions} = $data->{NODE_OPTIONS} // '';
  $out = "configmap/$reader_config patched\n";
} elsif ($line =~ /^-n channels get (communicationchannel|secret|configmap) (\S+)$/) {
  my ($kind, $name) = ($1, $2);
  if (!$state->{objects}{"$kind/$name"}) {
    $status = 1;
    $err = sprintf qq{Error from server (NotFound): %s "%s" not found\n}, resource_of($kind), $name;
  } else {
    $out = "$name\n";
  }
} elsif ($line eq '-n channels get deployment fake-slack-provider') {
  if (!$state->{objects}{'deployment/fake-slack-provider'}) {
    $status = 1;
    $err = qq{Error from server (NotFound): deployments.apps "fake-slack-provider" not found\n};
  } else {
    $out = "fake-slack-provider\n";
  }
} elsif ($line =~ m{^-n channels rollout status deployment/(channel-reader-chatllm|fake-slack-provider) --timeout=\d+s$}) {
  my $name = $1;
  if ($name eq 'channel-reader-chatllm' && $state->{channelReaderNotReady}) {
    $status = 1;
    $err = "error: timed out waiting for the condition\n";
  } else {
    $out = qq{deployment "$name" successfully rolled out\n};
  }
} elsif ($line =~ m{^-n control-plane rollout status deployment/control-api --timeout=\d+s$}) {
  $out = qq{deployment "control-api" successfully rolled out\n};
} elsif ($line =~ m{^-n channels get deployment channel-reader-chatllm -o jsonpath=\S*credentials-revision\}$}) {
  $out = $state->{revision};
} elsif ($line =~ /^get pods -A -o jsonpath=/) {
  $out = "$image\n";
} elsif ($line eq 'create -f -') {
  # kubectl creates each item it can and reports each one that already exists
  # (its create builder continues on error), then exits 1.
  open my $input, '>>', "$dir/create-input.json" or fatal("cannot write $dir/create-input.json: $!");
  print {$input} "$stdin\n";
  close $input or fatal("cannot close $dir/create-input.json: $!");
  my $list = JSON::PP->new->decode($stdin);
  my %kinds = map { lc $_->{kind} => 1 } @{ $list->{items} };
  push @{ $state->{createdKinds} //= [] }, join(',', sort keys %kinds);
  for my $item (@{ $list->{items} }) {
    my $kind = lc $item->{kind};
    my $name = $item->{metadata}{name};
    if ($state->{objects}{"$kind/$name"}) {
      $status = 1;
      $err .= sprintf qq{Error from server (AlreadyExists): error when creating "STDIN": %s "%s" already exists\n},
        resource_of($kind), $name;
    } else {
      $state->{objects}{"$kind/$name"} = JSON::PP::true;
    }
  }
  if ($kinds{communicationchannel}) {
    $state->{nodeOptionsAtChannelCreate} = $state->{nodeOptions};
    if ($mode eq 'A') {
      $status = 1;
      $err .= "error: the stub's create of the channels fails in mode A\n";
    }
  }
  # HCC derives channel-reader's credentials revision from the Secrets the
  # Host's channels reference, so it rolls channel-reader while a lane channel
  # exists.
  $state->{revision} = 'rev-lane'
    if grep { m{^communicationchannel/lane-slack-} } keys %{ $state->{objects} };
} elsif ($line =~ /^-n channels create configmap fake-slack-provider /) {
  if ($state->{objects}{'configmap/fake-slack-provider'}) {
    $status = 1;
    $err = qq{error: failed to create configmap: configmaps "fake-slack-provider" already exists\n};
  } else {
    $state->{objects}{'configmap/fake-slack-provider'} = JSON::PP::true;
  }
} elsif ($line =~ /^apply -f (\S+)$/) {
  $state->{objects}{$_} = JSON::PP::true for manifest_objects($1);
} elsif ($line =~ m{^-n control-plane set env deployment/control-api -c control-api $root_env=(\S+)$}) {
  $state->{env} = $1;
} elsif ($line eq "-n control-plane set env deployment/control-api -c control-api $root_env-") {
  $state->{env} = '';
} elsif ($line =~ /^get pods -n channels -l (\S+) --field-selector=status\.phase=Running -o jsonpath=/) {
  my $selector = $1;
  if ($selector eq 'app=channel-reader,clerum.io/host=chatllm') {
    $out = "channel-reader-pod\tTrue\t\n";
  } elsif ($selector eq 'app=fake-slack-provider') {
    $out = "fake-slack-provider-pod\tTrue\t\n";
  } else {
    fatal("unknown selector $selector");
  }
} elsif ($line =~ m{^-n channels get pod channel-reader-pod -o jsonpath=\S*credentials-revision\}$}) {
  $out = $state->{revision};
} elsif ($line eq '-n channels logs channel-reader-pod') {
  # The lines channel-reader prints (channel-reader/src/main.ts and
  # channel-reader/src/channels/slack.ts).
  $out = "[Main] Channel-reader handoff server listening on 8099\n";
  $out .= "[Slack] Connected as \@$_\n" for @{ $state->{slackConnected} };
  if ($mode eq 'C' && $state->{replayed}) {
    my $now = time;
    push @{ $state->{windowReadAt} //= [] }, $now;
    $out .= read_fixture("$dir/channel-reader.log");
    # A case that sets windowLateAfterSeconds in state.json also gives
    # channel-reader-late.log: its lines join the log on a window read that
    # starts at least that many seconds after the first window read.
    if (defined(my $late_after = $state->{windowLateAfterSeconds})) {
      my $late = read_fixture("$dir/channel-reader-late.log");
      $out .= $late if $now - $state->{windowReadAt}[0] >= $late_after;
    }
    $out .= ($state->{admission} // {})->{log} // '';
  }
} elsif ($line eq '-n channels get pod channel-reader-pod -o jsonpath={.status.containerStatuses[0].restartCount}') {
  $out = '0';
} elsif ($line =~ m{^-n channels exec fake-slack-provider-pod -c server -- node /app/server\.cjs replay \d+$}) {
  if ($mode eq 'C') {
    $out = read_fixture("$dir/replay.json");
    $state->{replayed} = JSON::PP::true;
  } else {
    $status = 1;
    $err = "error: the stub's replay fails in mode B\n";
  }
} elsif ($mode eq 'C' && $line eq '-n channels logs fake-slack-provider-pod -c server') {
  # The fake provider's log of the run: its context reads, users.info lookups
  # and chat posts, once the replay ran, then the notices of the access checks.
  $out = read_fixture("$dir/fake-slack-provider.log") if $state->{replayed};
  $out .= ($state->{admission} // {})->{notices} // '';
} elsif ($mode eq 'C'
  && $line eq '-n channels logs -l app.kubernetes.io/name=workflow-approval-request-reader --tail=-1') {
  # The reader pods' log: empty.
} elsif ($line =~ /^-n channels delete (communicationchannel) (\S+) --ignore-not-found --timeout=20s$/
  || $line =~ /^-n channels delete (secret|configmap) (\S+) --ignore-not-found$/) {
  my ($kind, $name) = ($1, $2);
  $state->{nodeOptionsAtChannelDelete} = $state->{nodeOptions} if $kind eq 'communicationchannel';
  delete $state->{objects}{"$kind/$name"};
  # HCC derives channel-reader's credentials revision from the Secrets the
  # Host's channels reference: once no lane channel is left, it is the pre-run
  # value again.
  $state->{revision} = 'rev-before'
    unless grep { m{^communicationchannel/lane-slack-} } keys %{ $state->{objects} };
} elsif ($line =~ /^delete -f (\S+) --ignore-not-found --timeout=20s$/) {
  delete $state->{objects}{$_} for manifest_objects($1);
} elsif ($line eq "$psql$sql{laneRows}") {
  $out = "$db->{laneIdentities}|$db->{laneUnmatched}\n";
} elsif ($line eq "$psql$sql{fixtureUsers}") {
  $out = "$db->{fixtureUsers}\n";
} elsif ($line eq "$psql$sql{fixtureUserId}") {
  $out = "$db->{fixtureUserId}\n";
} elsif ($line eq "$psql$sql{emailLink}") {
  $out = "$db->{emailLinkOrigin}\n" if $state->{replayed} && defined $db->{emailLinkOrigin};
} elsif ($line eq "$psql$sql{cleanup}") {
  $out = "DELETE 0\n";
  $db->{cleanups} = ($db->{cleanups} // 0) + 1;
  $db->{laneIdentities} = 0;
  $db->{laneUnmatched} = 0;
  $state->{db} = $db;
} elsif ($mode eq 'C' && $line eq $sign_in_exec) {
  $out = sign_in_answer($state, JSON::PP->new->decode($stdin));
} elsif ($mode eq 'C' && $line eq $control_api_exec) {
  # `kubectl exec -i` runs `node -` with the lane's stdin as its program; only the
  # first line of that program differs between calls. When the remote command ends
  # with a status other than 0, kubectl adds its own line and ends with that status.
  my ($call) = $stdin =~ /\AglobalThis\.LANE_ADMIN_CALL = (\{.*\})\n'use strict'\n/
    or fatal('the program on stdin is not one of admin-operations.cjs');
  ($out, my $message) = admin_answer($state, JSON::PP->new->utf8->decode($call));
  if ($message ne '') {
    $status = 1;
    $err = "admin-operations: $message\ncommand terminated with exit code 1\n";
  }
} elsif ($mode eq 'C'
  && $line =~ m{^-n channels exec fake-slack-provider-pod -c server -- node /app/server\.cjs admission (\d+) ([1-4])$}) {
  my ($epoch, $number) = ($1, $2);
  my $event_id = sprintf 'slack:T00000001:C00000001:%08x-0000-4000-8000-%012d', $epoch, 200 + $number;
  $out = qq({"number":$number,"app":"A","providerEventId":"$event_id","status":200,"body":{"ok":true},"verdict":"handoff"}\n);
  admission_message($state, $number, $event_id);
} elsif ($mode eq 'C' && $line eq '-n mcp-host get host chatllm -o jsonpath={.spec.contextRef}') {
  $out = 'context1';
} elsif ($mode eq 'C' && $line eq "$psql$admission_sql{now}") {
  $out = "$timestamp\n";
} elsif ($mode eq 'C' && $line eq "$psql$admission_sql{identity}") {
  my $origin = exists $state->{admissionOrigin} ? $state->{admissionOrigin} : 'email';
  $out = "$origin\n" if defined $origin;
} elsif ($mode eq 'C' && $line eq "$psql$admission_sql{grants}") {
  # psql prints one command tag per statement of a -c string.
  $out = "DELETE 1\nDELETE 1\n";
  delete $state->{admission}{openedAt};
} else {
  append_log("unknown $logged");
  fatal("unknown command line '$line'");
}

print STDOUT $out;
print STDERR $err;
# A failed call changes nothing, except `create -f -`, which keeps the items it
# created.
write_state($state) if $status == 0 || $line eq 'create -f -';
append_log("done $logged");
exit $status;
