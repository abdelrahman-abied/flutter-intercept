import 'dart:convert';
import 'package:dio/dio.dart';
import 'package:flutter/foundation.dart';
import 'package:http/http.dart' as http;
import 'models.dart';

const base = String.fromEnvironment('BASE');

class Api {
  final dio = Dio(BaseOptions(baseUrl: base));

  // http, await, cast in the same function chain.
  Future<User> user(String path) async {
    final r = await http.get(Uri.parse('$base$path'));
    return User.fromJson(jsonDecode(r.body) as Map<String, dynamic>);
  }

  // dio, raw map returned; parsed one layer up.
  Future<Map<String, dynamic>> orderRaw(String path) async {
    final r = await dio.get<Map<String, dynamic>>(path);
    return r.data!;
  }

  Future<Product> productThen(String path) {
    return dio.get<Map<String, dynamic>>(path).then((r) => Product.fromJson(r.data!));
  }

  Future<User> userInIsolate(String path) async {
    final r = await http.get(Uri.parse('$base$path'));
    return compute(parseUser, r.body);
  }

  Future<List<dynamic>> list(String path) async {
    final r = await http.get(Uri.parse('$base$path'));
    return jsonDecode(r.body) as List<dynamic>;
  }

  Future<String> text(String path) async => (await http.get(Uri.parse('$base$path'))).body;
}

User parseUser(String body) => User.fromJson(jsonDecode(body) as Map<String, dynamic>);

class OrderRepo {
  OrderRepo(this.api);
  final Api api;
  Future<Order> order(String path) async {
    final raw = await api.orderRaw(path);
    return Order.fromJson(raw);
  }
}
