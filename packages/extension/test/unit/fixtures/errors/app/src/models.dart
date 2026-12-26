class User {
  User(this.id, this.name, this.city);
  final int id;
  final String name;
  final String? city;

  factory User.fromJson(Map<String, dynamic> json) {
    return User(
      json['id'] as int,
      json['name'] as String,
      (json['address'] as Map<String, dynamic>?)?['city'] as String?,
    );
  }
}

class Order {
  Order(this.total);
  final double total;
  // Implicit cast from dynamic (no `as`).
  factory Order.fromJson(Map<String, dynamic> json) => Order(json['total']);
}

class Product {
  Product(this.title, this.tags);
  final String title;
  final List<String> tags;
  factory Product.fromJson(Map<String, dynamic> json) =>
      Product(json['title'], (json['tags'] as List).map((e) => e as String).toList());
}
