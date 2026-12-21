import 'dart:convert';

import 'package:flutter/foundation.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:material_ui/material_ui.dart';
import 'package:utah_view/app.dart';
import 'package:utah_view/core/api/models/models.dart';
import 'package:utah_view/core/api/news_repository.dart';
import 'package:utah_view/core/api/parsers.dart';
import 'package:utah_view/core/api/providers.dart';
import 'package:utah_view/core/auth/reader_account.dart';
import 'package:utah_view/core/domain/story_filters.dart';
import 'package:utah_view/core/domain/story_search.dart';
import 'package:utah_view/core/storage/key_value_store.dart';
import 'package:utah_view/shared/widgets/brand.dart';

import '../support/app_harness.dart';
import '../support/fixtures.dart';
import '../support/test_harness.dart';

Finder get _feed => find
    .byWidgetPredicate(
      (w) => w is Scrollable && w.axisDirection == AxisDirection.down,
    )
    .first;

void main() {
  final stories = parseStoryList(fixture('stories.json'));
  final layout = parseLayoutConfig(fixture('layout.json'));
  final lead = stories.firstWhere((s) => s.id == layout.heroLead);

  setUpAll(loadAppFonts);

  group('Home', () {
    testWidgets('renders the front page from cache while offline', (
      tester,
    ) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/home'));
      await settle(tester);

      expect(find.text(lead.title), findsOneWidget);
      expect(find.text('Industry and Everything Else'), findsOneWidget);

      for (final heading in [
        'EDITORIAL & OPINION',
        'AROUND THE WORLD',
        'IN THIS ISSUE',
        'THE UTAH LENS',
      ]) {
        await tester.scrollUntilVisible(
          find.text(heading),
          400,
          scrollable: _feed,
        );
        expect(find.text(heading), findsOneWidget, reason: heading);
      }
      expect(find.text('01'), findsOneWidget);
      // Data Brief is empty in the live layout, so it is hidden.
      expect(find.text('DATA BRIEF'), findsNothing);
      // The "Stay briefed" subscribe card now lives only in the More tab,
      // not at the bottom of the home feed.
    });

    testWidgets('two-column tablet layout', (tester) async {
      setScreenSize(tester, const Size(1024, 1366), ratio: 2);
      await tester.pumpWidget(routerTestApp(location: '/home'));
      await settle(tester);
      expect(find.text(lead.title), findsOneWidget);
      expect(find.text('FROM THIS ISSUE'), findsOneWidget);
    });

    testWidgets('tablet layout skips sections the editor hid', (tester) async {
      final stores = seededStores();
      final hidden = fixture('layout.json') as Map<String, dynamic>;
      final value = {
        ...hidden['value'] as Map<String, dynamic>,
        'hidden_sections': ['hero', 'editorial'],
        'section_labels': {'featured': 'This Month'},
      };
      await stores.apiCache.write(
        NewsRepository.layout.path,
        jsonEncode({
          't': DateTime(2026, 10, 6).millisecondsSinceEpoch,
          'd': {'value': value},
        }),
      );
      setScreenSize(tester, const Size(1024, 1366), ratio: 2);
      await tester.pumpWidget(routerTestApp(location: '/home', stores: stores));
      await settle(tester);
      expect(find.text(lead.title), findsNothing);
      expect(find.text('FROM THIS ISSUE'), findsNothing);
      expect(find.text('EDITORIAL & OPINION'), findsNothing);
      await tester.scrollUntilVisible(
        find.text('THIS MONTH'),
        400,
        scrollable: _feed,
      );
      expect(find.text('THIS MONTH'), findsOneWidget);
    });

    testWidgets('survives 200% text without overflow', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      tester.platformDispatcher.textScaleFactorTestValue = 2;
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      await tester.pumpWidget(routerTestApp(location: '/home'));
      await settle(tester);
      await tester.scrollUntilVisible(
        find.text('IN THIS ISSUE'),
        600,
        scrollable: _feed,
      );
      expect(tester.takeException(), isNull);
    });

    testWidgets('dark mode', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/home', dark: true));
      await settle(tester);
      expect(find.text(lead.title), findsOneWidget);
    });

    testWidgets('falls back to newest-first when the layout is unavailable', (
      tester,
    ) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(
        routerTestApp(
          location: '/home',
          stores: seededStores(withLayout: false),
        ),
      );
      await settle(tester, 40);
      expect(find.text(stories.first.title), findsOneWidget);
    });
  });

  group('Article', () {
    testWidgets('opens from the lead card, renders the body, saves offline', (
      tester,
    ) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/home'));
      await settle(tester);

      await tester.tap(find.text(lead.title));
      await settle(tester);

      // Header, byline and the HTML body from the cached detail.
      expect(find.text(lead.title), findsOneWidget);
      expect(find.textContaining('By ', findRichText: true), findsWidgets);
      final detail = parseStoryDetail(fixture('story_detail.json'));
      final firstWords = RegExp(r'<p>([^<]{20})').firstMatch(detail.body)![1]!;
      expect(
        find.textContaining(firstWords, findRichText: true),
        findsOneWidget,
      );

      await tester.tap(find.byTooltip('Save for later'));
      await settle(tester, 4);
      expect(find.text('Saved for offline reading'), findsOneWidget);
      expect(find.byTooltip('Remove from Saved'), findsOneWidget);

      // Back to Home, then the Saved tab lists it.
      await tester.tap(find.byType(BackButton));
      await settle(tester);
      await tester.tap(find.text('Saved'));
      await settle(tester);
      expect(find.text(lead.title), findsOneWidget);
      expect(find.textContaining('available offline'), findsOneWidget);
    });

    testWidgets('a website link opens the article above Home', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(
        routerTestApp(location: '/article.html?id=${lead.id}'),
      );
      await settle(tester);
      expect(find.byType(BackButton), findsOneWidget);
      expect(find.text(lead.title), findsOneWidget);

      await tester.tap(find.byType(BackButton));
      await settle(tester);
      expect(find.text('Industry and Everything Else'), findsOneWidget);
    });

    testWidgets('an unknown story shows a friendly message', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/story/missing'));
      await settle(tester, 80);
      expect(find.text('No connection'), findsOneWidget);
    });
  });

  testWidgets('an unpublished story disappears, cached copy included', (
    tester,
  ) async {
    setScreenSize(tester, const Size(390, 844));
    final stores = seededStores();
    final path = NewsRepository.story(lead.id).path;
    final adapter = FakeAdapter()
      ..routes['GET $path'] = (404, '{"error":"Not found"}');
    await tester.pumpWidget(
      routerTestApp(
        location: '/story/${lead.id}',
        stores: stores,
        api: fakeApi(adapter),
      ),
    );
    await settle(tester);
    expect(find.text('Story not available'), findsOneWidget);
    expect(find.text(lead.title), findsNothing);
    expect(stores.apiCache.read(path), isNull);
  });

  testWidgets('the logo on an article is a full-size tap target', (
    tester,
  ) async {
    setScreenSize(tester, const Size(390, 844));
    await tester.pumpWidget(routerTestApp(location: '/story/${lead.id}'));
    await settle(tester);
    final box = tester.getSize(
      find
          .ancestor(
            of: find.byType(UtvLogo),
            matching: find.byType(GestureDetector),
          )
          .first,
    );
    expect(box.shortestSide, greaterThanOrEqualTo(48));
  });

  for (final size in const [Size(320, 568), Size(844, 390)]) {
    testWidgets('the empty Saved screen survives the largest text at $size', (
      tester,
    ) async {
      setScreenSize(tester, size);
      tester.platformDispatcher.textScaleFactorTestValue = 3.1;
      addTearDown(tester.platformDispatcher.clearTextScaleFactorTestValue);
      await tester.pumpWidget(routerTestApp(location: '/saved'));
      await settle(tester);
      expect(tester.takeException(), isNull);
    });
  }

  group('Account', () {
    Future<void> open(
      WidgetTester tester, {
      AppStores? stores,
      FakeAdapter? adapter,
    }) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(
        routerTestApp(location: '/more', stores: stores, api: fakeApi(adapter)),
      );
      await settle(tester);
    }

    Future<void> askForReset(WidgetTester tester, String email) async {
      await tester.ensureVisible(find.text('Forgot your password?'));
      await settle(tester, 3);
      await tester.tap(find.text('Forgot your password?'));
      await settle(tester, 4);
      await tester.enterText(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.byType(TextField),
        ),
        email,
      );
      await tester.tap(find.text('Send link'));
      await settle(tester);
    }

    testWidgets('a forgotten password gets a reset link', (tester) async {
      final adapter = FakeAdapter()
        ..routes['POST /api/account/forgot'] = (
          200,
          '{"message":"Check your email"}',
        );
      await open(tester, adapter: adapter);
      await askForReset(tester, 'nope');
      expect(find.text('Enter the email you signed up with.'), findsOneWidget);
      await tester.enterText(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.byType(TextField),
        ),
        'reader@example.com',
      );
      await tester.tap(find.text('Send link'));
      await settle(tester);
      expect(find.textContaining('Check your inbox'), findsOneWidget);
      final sent = adapter.requests.singleWhere(
        (r) => r.uri.path == '/api/account/forgot',
      );
      expect(jsonDecode(sent.data as String), {'email': 'reader@example.com'});
    });

    testWidgets('too many reset requests show the server’s message', (
      tester,
    ) async {
      final adapter = FakeAdapter()
        ..routes['POST /api/account/forgot'] = (
          429,
          '{"error":"Try again in an hour."}',
        );
      await open(tester, adapter: adapter);
      await askForReset(tester, 'reader@example.com');
      expect(find.text('Try again in an hour.'), findsOneWidget);
    });

    testWidgets('an expired sign-in asks the reader to sign in again', (
      tester,
    ) async {
      final stores = seededStores();
      await stores.settings.write(
        'account_expired_email',
        'reader@example.com',
      );
      await open(tester, stores: stores);
      expect(find.textContaining('Your sign-in expired'), findsOneWidget);
      expect(find.text('reader@example.com'), findsOneWidget);
    });

    testWidgets('an unconfirmed email can have its link sent again', (
      tester,
    ) async {
      final stores = seededStores();
      for (final MapEntry(:key, :value) in {
        'account_token': 't',
        'account_email': 'reader@example.com',
        'account_unverified': 'true',
      }.entries) {
        await stores.settings.write(key, value);
      }
      final adapter = FakeAdapter()
        ..routes['POST /api/account/verify/resend'] = (
          200,
          '{"message":"Check your email"}',
        );
      await open(tester, stores: stores, adapter: adapter);
      await tester.tap(find.text('Confirm your email'));
      await settle(tester);
      expect(find.text('Check your email for the link.'), findsOneWidget);
      await settle(tester, 50); // Let the snack bar time out.
    });

    testWidgets('deleting an account forgets its bookmarks’ owner', (
      tester,
    ) async {
      final stores = seededStores();
      await stores.settings.write('account_token', 't');
      await stores.settings.write('account_email', 'reader@example.com');
      final adapter = FakeAdapter()
        ..routes['GET /api/me/saved'] = (200, '{"ids":[]}')
        ..routes['POST /api/account/delete'] = (200, '{"ok":true}')
        ..routes['POST /api/account/logout'] = (200, '{"ok":true}');
      await open(tester, stores: stores, adapter: adapter);
      final ref = ProviderScope.containerOf(
        tester.element(find.byType(Scaffold).first),
      );
      ref.listen(savedSyncProvider, (_, _) {});
      await settle(tester);
      await tester.tap(find.text('Delete account'));
      await settle(tester, 4);
      await tester.tap(
        find.descendant(
          of: find.byType(AlertDialog),
          matching: find.widgetWithText(TextButton, 'Delete'),
        ),
      );
      await settle(tester);
      expect(ref.read(readerAccountProvider), isNull);
      expect(stores.settings.read(SavedSync.previousAccountKey), isNull);
    });
  });

  group('Front page freshness', () {
    for (final (age, fetches) in [
      (const Duration(minutes: 5), 0),
      (const Duration(minutes: 20), 1),
    ]) {
      testWidgets('coming back after ${age.inMinutes} minutes', (tester) async {
        final adapter = FakeAdapter();
        final stores = AppStores.inMemory();
        await stores.apiCache.write(
          NewsRepository.stories.path,
          jsonEncode({
            't': DateTime.now().subtract(age).millisecondsSinceEpoch,
            'd': fixture('stories.json'),
          }),
        );
        final container = ProviderContainer(
          overrides: [
            appStoresProvider.overrideWithValue(stores),
            apiClientProvider.overrideWithValue(fakeApi(adapter)),
          ],
        );
        container.read(resumeProvider);
        container.listen(storiesProvider, (_, _) {});
        await settle(tester, 3);
        int count() => adapter.requests
            .where((r) => r.uri.path == NewsRepository.stories.path)
            .length;
        final before = count();
        for (final state in [
          AppLifecycleState.inactive,
          AppLifecycleState.hidden,
          AppLifecycleState.inactive,
          AppLifecycleState.resumed,
        ]) {
          tester.binding.handleAppLifecycleStateChanged(state);
        }
        await settle(tester, 3);
        expect(count() - before, fetches);
        container.dispose();
        await tester.pump(const Duration(seconds: 30));
      });
    }
  });

  group('Sections', () {
    testWidgets('categories use the website filter rule', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/sections'));
      await settle(tester);

      for (final category in NavCategory.fallback) {
        expect(find.text(category.text), findsOneWidget);
      }
      final europe = storiesForCategory(
        stories,
        const NavCategory(text: 'Europe'),
      );
      await tester.tap(find.text('Europe'));
      await settle(tester);
      expect(find.text('${europe.length} articles'), findsOneWidget);
      expect(find.text(europe.first.title), findsOneWidget);
    });

    testWidgets('a section includes Global and The Utah Lens', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/sections/c/Opinion'));
      await settle(tester);
      final expected = storiesForCategory(
        stories,
        const NavCategory(text: 'Opinion', section: true),
      );
      expect(find.text('${expected.length} articles'), findsOneWidget);
    });

    testWidgets('archive groups stories by issue month', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/sections/archive'));
      await settle(tester);
      expect(find.text('${stories.length} articles'), findsOneWidget);
      final newest = archiveStories(stories).first;
      expect(find.text(newest.title), findsOneWidget);
    });
  });

  group('Search', () {
    testWidgets('searches the cached list from the Home app bar', (
      tester,
    ) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/home'));
      await settle(tester);

      await tester.tap(find.byTooltip('Search'));
      await settle(tester);
      expect(find.text('BROWSE BY REGION'), findsOneWidget);

      await tester.enterText(find.byType(TextField), 'korea');
      await settle(tester, 3);
      final expected = searchStories(stories, 'korea');
      expect(expected, isNotEmpty);
      expect(find.text('${expected.length} results'), findsOneWidget);

      await tester.enterText(find.byType(TextField), 'zzzzqx');
      await settle(tester, 3);
      expect(find.textContaining('No results'), findsOneWidget);
    });
  });

  group('More', () {
    testWidgets('lists About pages and settings', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/more'));
      await settle(tester);
      expect(find.text('Our Mission'), findsOneWidget);
      // The CMS's internal "Home Page" entry is hidden.
      expect(find.text('Home Page'), findsNothing);
      for (final page in parsePageList(fixture('pages.json'))) {
        if (page.slug == 'the-communist-weekly' ||
            page.slug == 'bi-monthly-news-letter') {
          expect(find.text(page.title), findsNothing);
        }
      }
      // Signing in joins the newsletter, and the sign-in section says so.
      expect(
        find.textContaining('subscribes you to our free monthly newsletter'),
        findsOneWidget,
      );

      // The sign-in section sits above it, so scroll it into view first.
      await tester.ensureVisible(find.text('Our Mission'));
      await settle(tester);
      await tester.tap(find.text('Our Mission'));
      await settle(tester);
      expect(
        find.textContaining('make global news accessible', findRichText: true),
        findsOneWidget,
      );
    });

    testWidgets('appearance and text size settings', (tester) async {
      setScreenSize(tester, const Size(390, 844));
      await tester.pumpWidget(routerTestApp(location: '/more'));
      await settle(tester);
      // Build the row (lazy list), then bring it fully on screen.
      await tester.scrollUntilVisible(
        find.text('Dark'),
        300,
        scrollable: _feed,
      );
      await tester.ensureVisible(find.text('Dark'));
      await settle(tester, 3);
      await tester.tap(find.text('Dark'));
      await settle(tester, 4);
      final context = tester.element(find.text('Dark'));
      expect(Theme.of(context).brightness, Brightness.dark);

      // A+ in the article sheet and this slider share one setting.
      await tester.ensureVisible(find.byType(Slider));
      await settle(tester, 3);
      expect(find.text('Default'), findsOneWidget);
      await tester.drag(find.byType(Slider), const Offset(400, 0));
      await settle(tester, 3);
      expect(find.text('Largest'), findsOneWidget);
    });

    // App Review (guideline 4.8) wants Sign in with Apple wherever Google
    // sign-in is offered on iOS; Android has no native Apple sign-in.
    for (final (platform, shown) in [
      (TargetPlatform.iOS, true),
      (TargetPlatform.android, false),
    ]) {
      testWidgets('Sign in with Apple on ${platform.name}: $shown', (
        tester,
      ) async {
        debugDefaultTargetPlatformOverride = platform;
        setScreenSize(tester, const Size(390, 844));
        await tester.pumpWidget(routerTestApp(location: '/more'));
        await settle(tester);
        await tester.scrollUntilVisible(
          find.text('Continue with Google'),
          300,
          scrollable: _feed,
        );
        expect(
          find.text('Continue with Apple'),
          shown ? findsOneWidget : findsNothing,
        );
        debugDefaultTargetPlatformOverride = null;
      });
    }
  });
}
