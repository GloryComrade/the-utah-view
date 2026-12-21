import 'dart:convert';
import 'dart:typed_data';

import 'package:dio/dio.dart';
import 'package:flutter_riverpod/flutter_riverpod.dart';
import 'package:flutter_test/flutter_test.dart';
import 'package:utah_view/core/api/api_client.dart';
import 'package:utah_view/core/api/models/models.dart';
import 'package:utah_view/core/api/providers.dart';
import 'package:utah_view/core/auth/reader_account.dart';
import 'package:utah_view/core/storage/key_value_store.dart';
import 'package:utah_view/features/saved/saved_stories.dart';

/// One reader account's bookmarks on the server, shared by several devices.
class FakeSavedServer implements HttpClientAdapter {
  FakeSavedServer([List<String>? ids]) : ids = [...?ids];

  List<String> ids;
  int puts = 0;

  /// Stories the API can't serve right now.
  final unavailable = <String>{};

  /// Set to reject every session, as the Worker does once they expire.
  bool sessionsExpired = false;

  /// What the Worker says about the email, when it says anything.
  bool? verified;

  /// The most stories the account keeps.
  int limit = 500;

  @override
  Future<ResponseBody> fetch(
    RequestOptions options,
    Stream<Uint8List>? requestStream,
    Future<void>? cancelFuture,
  ) async {
    ResponseBody ok(Object body) => ResponseBody.fromString(
      jsonEncode(body),
      200,
      headers: {
        Headers.contentTypeHeader: ['application/json'],
      },
    );
    final path = options.uri.path;
    if (sessionsExpired && options.headers['Authorization'] != null) {
      return ResponseBody.fromString('{"error":"Unauthorized"}', 401);
    }
    if (path == '/api/account/delete' || path == '/api/account/logout') {
      return ok({'ok': true});
    }
    if (path == '/api/me/saved' && options.method == 'GET') {
      return ok({'ids': ids, 'verified': ?verified});
    }
    if (path == '/api/me/saved' && options.method == 'PUT') {
      puts++;
      final body = jsonDecode(options.data as String) as Map<String, dynamic>;
      ids = [for (final id in (body['ids'] as List).take(limit)) id as String];
      return ok({'ids': ids});
    }
    if (path.startsWith('/api/stories/')) {
      final id = Uri.decodeComponent(path.split('/').last);
      if (unavailable.contains(id)) {
        return ResponseBody.fromString('{"error":"Not found"}', 404);
      }
      return ok({'id': id, 'title': 'Story $id', 'body': '<p>$id</p>'});
    }
    throw DioException.connectionError(requestOptions: options, reason: 'x');
  }

  @override
  void close({bool force = false}) {}
}

/// A phone signed in to the shared account, with its own local storage.
class Device {
  Device(FakeSavedServer server) : stores = AppStores.inMemory() {
    for (final MapEntry(:key, :value) in {
      'account_token': 'session-token',
      'account_email': 'reader@example.com',
      'account_name': 'Reader',
    }.entries) {
      stores.settings.write(key, value);
    }
    api = ApiClient(
      dio: Dio(
        BaseOptions(
          baseUrl: 'https://api.theutahview.com',
          responseType: ResponseType.plain,
        ),
      )..httpClientAdapter = server,
    );
  }

  final AppStores stores;
  late final ApiClient api;
  ProviderContainer? _c;

  /// Opens the app (a fresh container over the same storage).
  Future<ProviderContainer> launch() async {
    _c?.dispose();
    final c = _c = ProviderContainer(
      overrides: [
        appStoresProvider.overrideWithValue(stores),
        apiClientProvider.overrideWithValue(api),
      ],
    );
    addTearDown(c.dispose);
    await c.read(savedSyncProvider).schedule();
    return c;
  }

  /// Stores a session for [email], as signing in does.
  Future<void> signIn(String email) async {
    await stores.settings.write('account_token', 'token-$email');
    await stores.settings.write('account_email', email);
  }

  List<String> savedIds() =>
      [for (final s in _c!.read(savedStoriesProvider)) s.story.id]..sort();

  Future<void> save(String id) async {
    await _c!
        .read(savedStoriesProvider.notifier)
        .save(StoryDetail(id: id, title: id, body: '<p>$id</p>'));
    await _c!.read(savedSyncProvider).schedule();
  }

  Future<void> remove(String id) async {
    await _c!.read(savedStoriesProvider.notifier).remove(id);
    await _c!.read(savedSyncProvider).schedule();
  }
}

void main() {
  group('mergeSavedIds', () {
    test('first sync keeps everything from both sides', () {
      final m = mergeSavedIds(local: ['a', 'b'], remote: ['b', 'c']);
      expect(m.ids, ['a', 'b', 'c']);
      expect(m.toDownload, ['c']);
      expect(m.toRemove, isEmpty);
    });

    test('a story removed on this device is dropped from the account', () {
      final m = mergeSavedIds(
        local: ['a'],
        remote: ['a', 'b'],
        base: {'a', 'b'},
      );
      expect(m.ids, ['a']);
      expect(m.toDownload, isEmpty);
    });

    test('a story removed on another device is removed here too', () {
      final m = mergeSavedIds(
        local: ['a', 'b'],
        remote: ['a'],
        base: {'a', 'b'},
      );
      expect(m.ids, ['a']);
      expect(m.toRemove, ['b']);
    });

    test('saves on both sides since the last sync are all kept', () {
      final m = mergeSavedIds(
        local: ['a', 'x'],
        remote: ['a', 'y'],
        base: {'a'},
      );
      expect(m.ids, ['a', 'x', 'y']);
      expect(m.toDownload, ['y']);
    });
  });

  test('saving on one phone keeps what another phone saved', () async {
    final server = FakeSavedServer();
    final phoneA = Device(server);
    final phoneB = Device(server);
    await phoneA.launch();
    await phoneB.launch();

    await phoneA.save('x');
    expect(server.ids, ['x']);

    // Phone B has been signed in all along and saves something else.
    await phoneB.save('y');
    expect(server.ids..sort(), ['x', 'y']);
    expect(phoneB.savedIds(), ['x', 'y']);

    // Phone A picks up y on its next launch.
    await phoneA.launch();
    expect(phoneA.savedIds(), ['x', 'y']);
  });

  test('removing on one phone removes it everywhere', () async {
    final server = FakeSavedServer();
    final phoneA = Device(server);
    final phoneB = Device(server);
    await phoneA.launch();
    await phoneA.save('x');
    await phoneA.save('y');
    await phoneB.launch();
    expect(phoneB.savedIds(), ['x', 'y']);

    await phoneA.remove('x');
    expect(server.ids, ['y']);

    await phoneB.launch();
    expect(phoneB.savedIds(), ['y']);
    expect(server.ids, ['y']);
  });

  test('signing in on a new phone merges instead of replacing', () async {
    final server = FakeSavedServer(['x']);
    final phone = Device(server);
    // Bookmarks made before signing in on this phone.
    await phone.stores.settings.delete('account_token');
    final c = await phone.launch();
    await c
        .read(savedStoriesProvider.notifier)
        .save(const StoryDetail(id: 'local', title: 'Local'));
    expect(server.ids, ['x']);

    await phone.stores.settings.write('account_token', 'session-token');
    await phone.launch();
    expect(phone.savedIds(), ['local', 'x']);
    expect(server.ids..sort(), ['local', 'x']);
  });

  test('a story that fails to download stays in the account', () async {
    final server = FakeSavedServer(['x', 'y'])..unavailable.add('y');
    final phone = Device(server);
    await phone.launch();
    expect(phone.savedIds(), ['x']);
    expect(server.ids, ['x', 'y']);

    // Version 1.0.0 deleted it from the account on the next sync.
    await phone.launch();
    await phone.save('z');
    expect(server.ids..sort(), ['x', 'y', 'z']);

    server.unavailable.clear();
    await phone.launch();
    expect(phone.savedIds(), ['x', 'y', 'z']);
  });

  test('the agreed set version 1.0.0 left behind is ignored', () async {
    final server = FakeSavedServer(['x', 'y']);
    final phone = Device(server);
    await phone.stores.settings.write(
      'saved_sync_base:reader@example.com',
      jsonEncode(['x', 'y']),
    );
    await phone.launch();
    expect(phone.savedIds(), ['x', 'y']);
    expect(server.ids..sort(), ['x', 'y']);
  });

  test('stories past the account limit stay on the phone', () async {
    final server = FakeSavedServer()..limit = 2;
    final phone = Device(server);
    await phone.launch();
    await phone.save('a');
    await phone.save('b');
    await phone.save('c');
    await phone.launch();
    await phone.launch();
    expect(phone.savedIds(), ['a', 'b', 'c']);
    expect(server.ids, hasLength(2));
  });

  test('an expired session signs out, keeps bookmarks and says so', () async {
    final server = FakeSavedServer(['x']);
    final phone = Device(server);
    await phone.launch();
    server.sessionsExpired = true;
    final c = await phone.launch();
    expect(c.read(readerAccountProvider), isNull);
    expect(c.read(expiredSignInProvider), 'reader@example.com');
    expect(phone.savedIds(), ['x']);
    expect(phone.stores.settings.read('account_token'), isNull);

    // Still says so after a restart, and signing back in loses nothing.
    final again = await phone.launch();
    expect(again.read(expiredSignInProvider), 'reader@example.com');
    server.sessionsExpired = false;
    await phone.signIn('reader@example.com');
    await phone.launch();
    expect(phone.savedIds(), ['x']);
    expect(server.ids, ['x']);
  });

  test("one reader's bookmarks don't move to another's account", () async {
    final first = FakeSavedServer(['theirs']);
    final phone = Device(first);
    final c = await phone.launch();
    await c.read(readerAccountProvider.notifier).logOut();
    await pumpEventQueue();
    // Signed out, the phone keeps them, and the reader saves one more.
    expect(phone.savedIds(), ['theirs']);
    await phone.save('mine');

    first.ids = ['other'];
    await phone.signIn('someone@example.com');
    await phone.launch();
    expect(phone.savedIds(), ['mine', 'other']);
    expect(first.ids..sort(), ['mine', 'other']);
  });

  test('signing back in to the same account keeps everything', () async {
    final server = FakeSavedServer(['x']);
    final phone = Device(server);
    final c = await phone.launch();
    await c.read(readerAccountProvider.notifier).logOut();
    await pumpEventQueue();
    await phone.signIn('reader@example.com');
    await phone.launch();
    expect(phone.savedIds(), ['x']);
    expect(server.ids, ['x']);
  });

  test('the server says whether the email is confirmed', () async {
    final server = FakeSavedServer()..verified = false;
    final phone = Device(server);
    var c = await phone.launch();
    expect(c.read(readerAccountProvider)!.verified, isFalse);
    c = await phone.launch();
    expect(c.read(readerAccountProvider)!.verified, isFalse);
    server.verified = true;
    c = await phone.launch();
    expect(c.read(readerAccountProvider)!.verified, isTrue);
  });
}
