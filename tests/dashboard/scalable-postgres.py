"""Validate the dashboard aggregate migration on a disposable socket-only PostgreSQL."""
import json
import os
import pathlib
import shutil
import subprocess
import tempfile

ROOT = pathlib.Path(__file__).resolve().parents[2]
configured = os.environ.get('MAHSHAR_PG_BIN')
if configured:
    BIN = pathlib.Path(configured)
elif shutil.which('initdb'):
    BIN = pathlib.Path(shutil.which('initdb')).resolve().parent
elif shutil.which('pg_config'):
    BIN = pathlib.Path(subprocess.run([shutil.which('pg_config'), '--bindir'], check=True, text=True, capture_output=True).stdout.strip())
else:
    BIN = pathlib.Path('/home/gurka/.local/state/mahshar-canary/pg/lib/postgresql/16/bin')
    if not BIN.is_dir():
        raise RuntimeError('PostgreSQL tools not found; install PostgreSQL or set MAHSHAR_PG_BIN')

ENV = dict(os.environ)
bundled_lib = BIN.parents[2] / 'x86_64-linux-gnu'
if bundled_lib.is_dir():
    ENV['LD_LIBRARY_PATH'] = str(bundled_lib)

with tempfile.TemporaryDirectory(prefix='mahshar-dashboard-pg-') as temporary:
    root = pathlib.Path(temporary)
    data = root / 'data'

    def run(args, **kwargs):
        return subprocess.run([str(value) for value in args], env=ENV, check=True, text=True, capture_output=True, timeout=90, **kwargs)

    run([BIN / 'initdb', '-D', data, '-U', 'dashboard_test', '-A', 'trust', '--no-sync'])
    started = False
    try:
        run([BIN / 'pg_ctl', '-D', data, '-l', root / 'postgres.log', '-o', f"-k {root} -p 55463 -c listen_addresses=''", '-w', 'start'])
        started = True

        def sql(statement: str) -> str:
            try:
                return run([BIN / 'psql', '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', root, '-p', '55463',
                            '-U', 'dashboard_test', '-d', 'postgres'], input=statement).stdout.strip()
            except subprocess.CalledProcessError as error:
                raise RuntimeError(f'PostgreSQL failed: {error.stderr}\nSQL:\n{statement[:4000]}') from error

        def expect_failure(statement: str) -> None:
            result = subprocess.run([str(BIN / 'psql'), '-X', '-qAt', '-v', 'ON_ERROR_STOP=1', '-h', str(root), '-p', '55463',
                                     '-U', 'dashboard_test', '-d', 'postgres'], env=ENV, text=True, input=statement,
                                    capture_output=True, timeout=30)
            if result.returncode == 0:
                raise AssertionError(f'expected SQL failure: {statement[:120]}')

        sql('CREATE ROLE anon; CREATE ROLE authenticated; CREATE ROLE service_role BYPASSRLS;')
        migrations = sorted((ROOT / 'supabase/migrations').glob('*.sql'), key=lambda path: path.name.split('_', 1)[0])
        core = [migration for migration in migrations if migration.name.split('_', 1)[0] <= '20260928000300']
        for migration in core:
            sql('BEGIN;\n' + migration.read_text() + '\nCOMMIT;')
        sql("GRANT USAGE ON SCHEMA public TO service_role; GRANT SELECT ON ALL TABLES IN SCHEMA public TO service_role;")
        aggregate = ROOT / 'supabase/migrations/20261113000100_dashboard_scalable_reads.sql'
        sql('BEGIN;\n' + aggregate.read_text() + '\nCOMMIT;')

        seller = '0x' + 'a' * 40
        other = '0x' + 'b' * 40
        listing_values = []
        purchase_values = []
        call_values = []
        for index in range(5000):
            api_id = f'00000000-0000-4000-8000-{index + 1:012x}'
            listing_values.append(
                f"('{api_id}','API {index}','fixture','Data',1,'pay-per-call','{seller}','public','https://example.com',true,'2026-01-01T00:00:00Z')"
            )
            purchase_values.append(
                f"('{api_id}','{api_id}',1,0.9,'2026-01-01T00:00:00Z')"
            )
            call_values.append(
                f"('{api_id}','{api_id}',10,true,'2026-01-01T00:00:00Z')"
            )
        sql("INSERT INTO public.api_listings(id,name,description,category,price_per_call,payment_model,seller_wallet,auth_type,endpoint_url,is_active,created_at) VALUES "
            + ','.join(listing_values) + ';')
        sql("INSERT INTO public.purchases(api_id,buyer_wallet,amount_usdc,seller_share_usdc,created_at,tx_hash) VALUES "
            + ','.join(f"('{api_id}','{api_id}',1,0.9,'2026-01-01T00:00:00Z','tx-{index}')" for index, api_id in enumerate(
                [f'00000000-0000-4000-8000-{index + 1:012x}' for index in range(5000)])) + ';')
        sql("INSERT INTO public.api_calls(api_id,buyer_wallet,latency_ms,success,payment_type,created_at) VALUES "
            + ','.join(f"('{api_id}','{api_id}',10,true,'pay-per-call','2026-01-01T00:00:00Z')" for api_id in
                       [f'00000000-0000-4000-8000-{index + 1:012x}' for index in range(5000)]) + ';')
        sql(f"INSERT INTO public.seller_withdrawals(seller_wallet,network_id,amount_usdc,net_amount_usdc,gas_cost_usdc,burn_intent,attestation,attestation_signature,status) VALUES('{seller}','eip155:5042',1,0.99,0.01,'{{}}','attestation','signature','pending_mint');")

        statistics = json.loads(sql(f"SET ROLE service_role; SELECT public.dashboard_seller_statistics('{seller}');"))
        assert statistics['total_calls'] == 5000, statistics
        assert statistics['listing_count'] == 5000, statistics
        assert statistics['active_listing_count'] == 5000, statistics
        assert statistics['accumulated_share'] == 4500, statistics
        assert statistics['in_flight_withdrawals'] == 1, statistics
        assert statistics['withdrawable_balance'] == 4499, statistics
        assert len(statistics['earnings_by_api']) == 100, len(statistics['earnings_by_api'])
        assert statistics['earnings_by_api_page'] == {'page': 1, 'limit': 100, 'has_more': True, 'next_page': 2}, statistics
        assert statistics['earnings_by_api_total_count'] == 5000, statistics

        second_earnings = json.loads(sql(
            f"SET ROLE service_role; SELECT public.dashboard_seller_earnings_by_api('{seller}',2,100);"
        ))
        assert len(second_earnings['earnings_by_api']) == 100, len(second_earnings['earnings_by_api'])
        assert second_earnings['earnings_by_api_page']['page'] == 2, second_earnings
        assert second_earnings['earnings_by_api_page']['has_more'] is True, second_earnings
        assert second_earnings['earnings_by_api'][0]['api_id'] != statistics['earnings_by_api'][0]['api_id'], second_earnings

        groups = json.loads(sql(f"SET ROLE service_role; SELECT public.dashboard_seller_call_groups('{seller}',NULL,NULL,100,2);"))
        assert len(groups['groups']) == 100, len(groups['groups'])
        assert groups['has_more'] is True, groups
        assert groups['next_cursor'] is not None, groups
        cursor = groups['next_cursor']
        next_groups = json.loads(sql(
            "SET ROLE service_role; SELECT public.dashboard_seller_call_groups(" +
            f"'{seller}','{cursor['lastCalled']}'::timestamptz,'{cursor['apiId']}'::uuid,100,2);"
        ))
        assert next_groups['groups'], next_groups
        assert next_groups['groups'][0]['api_id'] != groups['groups'][0]['api_id'], next_groups

        other_statistics = json.loads(sql(f"SET ROLE service_role; SELECT public.dashboard_seller_statistics('{other}');"))
        assert other_statistics['total_calls'] == 0, other_statistics
        assert other_statistics['listing_count'] == 0, other_statistics
        assert sql("SELECT has_function_privilege('anon','public.dashboard_seller_statistics(text)','EXECUTE');") == 'f'
        assert sql("SELECT has_function_privilege('authenticated','public.dashboard_seller_call_groups(text,timestamptz,uuid,integer,integer)','EXECUTE');") == 'f'
        assert sql("SELECT has_function_privilege('anon','public.dashboard_seller_earnings_by_api(text,integer,integer)','EXECUTE');") == 'f'
        assert sql("SELECT has_function_privilege('service_role','public.dashboard_seller_statistics(text)','EXECUTE');") == 't'
        assert sql("SELECT has_function_privilege('service_role','public.dashboard_seller_call_groups(text,timestamptz,uuid,integer,integer)','EXECUTE');") == 't'
        assert sql("SELECT has_function_privilege('service_role','public.dashboard_seller_earnings_by_api(text,integer,integer)','EXECUTE');") == 't'
        assert sql("SELECT to_regprocedure('public.dashboard_seller_call_groups(text,integer)') IS NULL;") == 't'
        expect_failure(f"SET ROLE anon; SELECT public.dashboard_seller_statistics('{seller}');")
        print('dashboard aggregate PostgreSQL validation passed')
    finally:
        if started:
            subprocess.run([str(BIN / 'pg_ctl'), '-D', str(data), '-m', 'immediate', '-w', 'stop'], env=ENV, check=True, capture_output=True, text=True, timeout=30)
